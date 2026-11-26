/*
 * `media` — video companion: the host side of the Watch feature.
 *
 * The browser extension (extension/) opens one WebSocket to /local/media/ext
 * and streams what the YouTube player is doing; this module turns it into three
 * slices and executes the tablet's commands by sending them back down that
 * socket. The core authenticates the socket before this module sees it: an
 * in-band handshake with the extension's media token, which opens /local/media/*
 * only (core/http.ts). Nothing here handles credentials.
 *
 * Slices
 *   media        slow state: identity, chapters, capability flags, caption meta, tabs, back
 *   media.pos    fast transport state (<= 4/s), interpolated on the tablet
 *   media.lines  bounded caption window around the playhead
 * Actions
 *   play pause toggle seek{to} seekBy{by} rate{value} volume{value} mute{on?}
 *   captions{on?} chapter{index|t} next prev back loop{mode|line|from,to} unloop
 *   save{note?} lines{from,count,key?,lineRev?} tab{key}
 *
 * Module config (modules.media): fastMinMs, windowBefore, windowAfter,
 * commandTimeoutMs. Playback raises no director hint (the tablet does not
 * switch to Watch by itself).
 *
 * Without an extension the slices say so (connected:false, tab:null) and every
 * action answers {ok:false, reason:'no-extension'}.
 *
 * `media.ext` {state, staleVersion?, wantVersion, pendingCode?, port} tells the tablet
 * how far the extension got. This module fills what it sees (connected, or a connected
 * extension that reported `{t:'stale'}`); the core overlays what only it sees (an
 * old 0.1.x build knocking with the old handshake, a link request awaiting [허용],
 * the port), see core/server.ts.
 */
import { extensionWantVersion } from '../../core/extension-info.js';
import type { HostModule, ModuleContext } from '../../core/types.js';
import { DEFAULT_MEDIA_CONFIG, MediaEngine, type MediaConfig } from './engine.js';
import { DEFAULT_LINK_OPTIONS, ExtensionLink, type LinkOptions } from './extension.js';
import { lastLinkText } from '../../core/ext-log.js';
import { LinkLog } from './linklog.js';
import { MAX_FRAME_BYTES } from './wire.js';

interface MediaModuleConfig extends Partial<MediaConfig> {
  commandTimeoutMs?: number;
  deadAfterMs?: number;
}

let engine: MediaEngine | null = null;
let links = new Set<ExtensionLink>();
let seq = 0;

function need(): MediaEngine {
  if (!engine) throw new Error('media 모듈이 실행 중이 아닙니다.');
  return engine;
}

const media: HostModule = {
  id: 'media',

  start(ctx: ModuleContext) {
    const cfg = (ctx.config ?? {}) as MediaModuleConfig;
    const num = (v: unknown, d: number, min: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min ? v : d);
    const wantVersion = extensionWantVersion();
    const eng = new MediaEngine({
      wantVersion,
      setState: (v) => ctx.setState(v),
      setSlice: (n, v) => ctx.setSlice(n, v),
      dataDir: ctx.dataDir,
      log: ctx.log,
      cfg: {
        fastMinMs: num(cfg.fastMinMs, DEFAULT_MEDIA_CONFIG.fastMinMs, 250),
        windowBefore: num(cfg.windowBefore, DEFAULT_MEDIA_CONFIG.windowBefore, 5),
        windowAfter: num(cfg.windowAfter, DEFAULT_MEDIA_CONFIG.windowAfter, 10),
      },
    });
    engine = eng;
    const opts: LinkOptions = {
      commandTimeoutMs: num(cfg.commandTimeoutMs, DEFAULT_LINK_OPTIONS.commandTimeoutMs, 200),
      deadAfterMs: num(cfg.deadAfterMs, DEFAULT_LINK_OPTIONS.deadAfterMs, 1000),
      wantVersion,
    };
    links = new Set();
    // One line when an extension connects and one when it goes (with why), so a gap can be explained later.
    const linkLog = new LinkLog(ctx.log, wantVersion, (last) => eng.setLastLink(last));

    // The extension's service worker connects here once the core's media-token handshake passed.
    // Whole caption tracks arrive in one frame: allow the wire limit (8 MiB), not the 1 MiB default.
    ctx.local.ws(
      '/ext',
      (socket, _req, info) => {
        const link = new ExtensionLink(`e${++seq}`, socket, eng, opts, ctx.log, (l) => links.delete(l), linkLog, info.mediaTokenId ?? '');
        links.add(link);
      },
      { maxPayload: MAX_FRAME_BYTES },
    );

    // Plain HTTP status for diagnostics (local secret header or media token header).
    // `lastText`: when the last connection closed and why, in one sentence (null if none closed yet).
    ctx.local.http('GET', '/status', (_req, _res, info) => {
      const last = linkLog.last;
      info.sendJson(200, {
        ok: true,
        connections: [...links].map((l) => ({ id: l.id, ext: l.ext })),
        last,
        lastText: last ? lastLinkText(last) : null,
        engine: eng.debug(),
      });
    });
  },

  stop() {
    for (const l of [...links]) l.close();
    links = new Set();
    engine?.stop();
    engine = null;
  },

  actions: {
    play: () => need().command('play', {}),
    pause: () => need().command('pause', {}),
    toggle: () => need().command('toggle', {}),
    seek: (args) => need().command('seek', args),
    seekBy: (args) => need().command('seekBy', args),
    rate: (args) => need().command('rate', args),
    volume: (args) => need().command('volume', args),
    mute: (args) => need().command('mute', args),
    captions: (args) => need().command('captions', args),
    chapter: (args) => need().command('chapter', args),
    next: () => need().command('next', {}),
    prev: () => need().command('prev', {}),
    back: () => need().command('back', {}),
    loop: (args) => need().loop(args),
    unloop: () => need().unloop(),
    save: (args) => need().save(args),
    lines: (args) => need().lines(args),
    tab: (args) => need().selectTab(args),
  },
};

export default media;
