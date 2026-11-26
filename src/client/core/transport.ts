/*
 * Transport: WebSocket first, long-poll fallback, same envelope (ARCHITECTURE §4).
 *
 * - Reconnects with exponential backoff (1 s … 8 s) and ±30 % jitter.
 * - If the WebSocket fails twice before ever delivering `hello`, switches to
 *   long-poll for the rest of this page's life (the periodic reload retries WS).
 * - resync() drops the connection and reconnects immediately; the server then
 *   sends a fresh hello + state. Missed events are never replayed.
 */
import { DEAD_AFTER_MS, PATH_POLL, PATH_SEND, PATH_WS, POLL_WAIT_MS, type ClientMsg, type ServerMsg } from '../../shared/protocol';
import { now } from './env';

export type ConnState = 'connecting' | 'online' | 'offline';
export type Mode = 'ws' | 'poll';

export interface TransportEvents {
  message: (msg: ServerMsg) => void;
  state: (state: ConnState, mode: Mode) => void;
  /** The server says this device is not (or no longer) paired. */
  unauthorized: () => void;
}

var BACKOFF_MIN = 1000;
var BACKOFF_MAX = 8000; // LAN only: retrying is cheap, and a restarted host should be found within seconds
var CONNECT_TIMEOUT = 10000;

export function backoffDelay(attempt: number, rnd?: number): number {
  var base = Math.min(BACKOFF_MAX, BACKOFF_MIN * Math.pow(2, Math.max(0, attempt)));
  var r = rnd === undefined ? Math.random() : rnd;
  return Math.round(base * (0.7 + r * 0.6));
}

export class Transport {
  mode: Mode;
  state: ConnState = 'offline';
  lastMsgAt = 0;
  private ev: TransportEvents;
  private ws: WebSocket | null = null;
  private wsHadHello = false;
  private wsFailures = 0;
  private attempt = 0;
  private retryTimer: any = null;
  private connectTimer: any = null;
  private sid = '';
  private rev = 0;
  private pollXhr: XMLHttpRequest | null = null;
  private pollMs = POLL_WAIT_MS;
  private gen = 0; // bumps on every (re)connect so stale callbacks can be ignored
  private stopped = false;

  constructor(ev: TransportEvents) {
    this.ev = ev;
    // `?transport=poll` forces long-poll (diagnostics on devices with flaky WebSockets).
    var forcePoll = /[?&]transport=poll\b/.test(window.location.search);
    this.mode = forcePoll || typeof (window as any).WebSocket === 'undefined' ? 'poll' : 'ws';
  }

  start(): void {
    this.connect();
  }

  /** Tell the transport the highest revision applied, for long-poll resync. */
  setRev(rev: number): void {
    this.rev = rev;
  }

  /** Drop the connection and reconnect now. */
  resync(): void {
    if (this.stopped) return;
    this.attempt = 0;
    this.teardown();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.teardown();
  }

  /** Send a message; false when not connected. */
  send(msg: ClientMsg): boolean {
    if (this.state !== 'online') return false;
    if (this.mode === 'ws') {
      if (!this.ws || this.ws.readyState !== 1) return false;
      try {
        this.ws.send(JSON.stringify(msg));
        return true;
      } catch (e) {
        return false;
      }
    }
    this.postSend(msg);
    return true;
  }

  // ---------------------------------------------------------------- internals

  private setState(s: ConnState): void {
    if (this.state === s) return;
    this.state = s;
    this.ev.state(s, this.mode);
  }

  private connect(): void {
    if (this.stopped) return;
    this.gen++;
    this.setState('connecting');
    if (this.mode === 'ws') this.connectWs();
    else {
      this.sid = '';
      this.poll();
    }
  }

  private teardown(): void {
    this.gen++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.retryTimer = this.connectTimer = null;
    if (this.ws) {
      var w = this.ws;
      this.ws = null;
      w.onopen = w.onmessage = w.onclose = w.onerror = null;
      try {
        w.close();
      } catch (e) {
        /* ignore */
      }
    }
    if (this.pollXhr) {
      var x = this.pollXhr;
      this.pollXhr = null;
      x.onreadystatechange = null;
      try {
        x.abort();
      } catch (e) {
        /* ignore */
      }
    }
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.teardown();
    this.setState('offline');
    var delay = backoffDelay(this.attempt++);
    var self = this;
    this.retryTimer = setTimeout(function () {
      self.retryTimer = null;
      self.connect();
    }, delay);
  }

  private received(msg: ServerMsg): void {
    this.lastMsgAt = now();
    if (msg.t === 'hello') {
      this.attempt = 0;
      if (typeof msg.pollMs === 'number' && msg.pollMs > 0) this.pollMs = msg.pollMs;
      if (this.mode === 'ws') {
        this.wsHadHello = true;
        this.wsFailures = 0;
      }
      this.setState('online');
    }
    this.ev.message(msg);
  }

  // ---- WebSocket

  private connectWs(): void {
    var self = this;
    var gen = this.gen;
    var loc = window.location;
    var url = (loc.protocol === 'https:' ? 'wss://' : 'ws://') + loc.host + PATH_WS;
    var ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.wsFailed();
      return;
    }
    this.ws = ws;
    var helloSeen = false;
    this.connectTimer = setTimeout(function () {
      if (gen !== self.gen || helloSeen) return;
      self.wsFailed();
    }, CONNECT_TIMEOUT);
    ws.onmessage = function (e: MessageEvent) {
      if (gen !== self.gen) return;
      var msg: any;
      try {
        msg = JSON.parse(e.data);
      } catch (err) {
        return;
      }
      if (!msg || typeof msg.t !== 'string') return;
      if (msg.t === 'hello') {
        helloSeen = true;
        if (self.connectTimer) clearTimeout(self.connectTimer);
        self.connectTimer = null;
      }
      if (msg.t === 'ping') {
        try {
          ws.send(JSON.stringify({ t: 'pong', ts: msg.ts }));
        } catch (err) {
          /* ignore */
        }
      }
      self.received(msg);
    };
    ws.onclose = function (e: CloseEvent) {
      if (gen !== self.gen) return;
      if (e && (e.code === 4401 || e.code === 4403)) {
        self.teardown();
        self.setState('offline');
        self.ev.unauthorized();
        return;
      }
      if (!helloSeen) self.wsFailed();
      else self.scheduleRetry();
    };
    ws.onerror = function () {
      /* onclose follows */
    };
  }

  private wsFailed(): void {
    this.wsFailures++;
    if (!this.wsHadHello && this.wsFailures >= 2) {
      // WebSocket seems blocked (proxy, old engine): use long-poll from now on.
      this.teardown();
      this.mode = 'poll';
      this.attempt = 0;
      this.connect();
      return;
    }
    this.scheduleRetry();
  }

  // ---- long-poll

  private poll(): void {
    var self = this;
    var gen = this.gen;
    var xhr = new XMLHttpRequest();
    this.pollXhr = xhr;
    var url = PATH_POLL + '?sid=' + encodeURIComponent(this.sid) + '&rev=' + this.rev + '&_=' + now();
    xhr.open('GET', url, true);
    var timer = setTimeout(function () {
      if (gen !== self.gen) return;
      xhr.onreadystatechange = null;
      try {
        xhr.abort();
      } catch (e) {
        /* ignore */
      }
      self.scheduleRetry();
    }, this.pollMs + 10000);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || gen !== self.gen) return;
      clearTimeout(timer);
      self.pollXhr = null;
      if (xhr.status === 401 || xhr.status === 403) {
        self.setState('offline');
        self.ev.unauthorized();
        return;
      }
      if (xhr.status !== 200) {
        self.scheduleRetry();
        return;
      }
      var body: any;
      try {
        body = JSON.parse(xhr.responseText);
      } catch (e) {
        self.scheduleRetry();
        return;
      }
      if (body && typeof body.sid === 'string') self.sid = body.sid;
      var msgs = body && body.msgs ? body.msgs : [];
      for (var i = 0; i < msgs.length; i++) {
        if (gen !== self.gen) return;
        if (msgs[i] && typeof msgs[i].t === 'string') self.received(msgs[i]);
      }
      if (gen === self.gen) self.poll();
    };
    xhr.send(null);
  }

  private postSend(msg: ClientMsg): void {
    var self = this;
    var gen = this.gen;
    var xhr = new XMLHttpRequest();
    xhr.open('POST', PATH_SEND + '?_=' + now(), true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || gen !== self.gen) return;
      if (xhr.status === 409) self.resync(); // session unknown to the server
      else if (xhr.status === 401 || xhr.status === 403) self.ev.unauthorized();
    };
    xhr.send(JSON.stringify({ sid: this.sid, msgs: [msg] }));
  }

  /** True when the link looks dead (no traffic for longer than the server's dead threshold). */
  silentTooLong(): boolean {
    return this.state === 'online' && now() - this.lastMsgAt > DEAD_AFTER_MS;
  }
}
