import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MediaEngine, type Caps, type CaptionInfo, type CommandResult, type Meta, type Tick } from '../src/host/modules/media/engine.js';
import type { Line } from '../src/host/modules/media/captions.js';
import { Throttle, type Clock } from '../src/host/modules/media/throttle.js';
import { formatMoment } from '../src/host/modules/media/moments.js';

class FakeClock implements Clock {
  t = 1_000_000;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  private next = 1;
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimeout(h: unknown) {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const n = this.timers[0];
      if (!n || n.at > end) break;
      this.timers.shift();
      this.t = Math.max(this.t, n.at);
      n.fn();
    }
    this.t = end;
  }
}

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const CAPS: Caps = { seek: true, rate: true, volume: true, captions: true, chapters: true, next: true, prev: true, loop: true };
const meta = (over: Partial<Meta> = {}): Meta => ({
  videoId: 'abc123XYZ_-',
  url: 'https://www.youtube.com/watch?v=abc123XYZ_-',
  title: 'A [test] video',
  channel: 'Some Channel',
  duration: 3 * 3600,
  live: false,
  chapters: [
    { t: 0, title: 'Intro' },
    { t: 600, title: 'Middle' },
  ],
  chaptersFrom: 'description',
  can: CAPS,
  ...over,
});
const tick = (over: Partial<Tick> = {}): Tick => ({ pos: 12.3, playing: true, rate: 1, volume: 1, muted: false, ad: false, ended: false, ...over });
const CAP_OK: CaptionInfo = { state: 'ok', path: 'intercept', lang: 'en', auto: false, translated: false, on: true };
const mkLines = (n: number): Line[] => Array.from({ length: n }, (_, i) => [i * 3, i * 3 + 2.5, `line ${i}`] as Line);

function harness(cfg: Record<string, number> = {}) {
  const clock = new FakeClock();
  const dataDir = mkdtempSync(join(tmpdir(), 'rz-media-'));
  dirs.push(dataDir);
  const out = { state: null as any, slices: {} as Record<string, any>, writes: {} as Record<string, number>, hints: [] as any[] };
  const engine = new MediaEngine({
    setState: (v) => (out.state = v),
    setSlice: (n, v) => {
      out.slices[n] = v;
      out.writes[n] = (out.writes[n] ?? 0) + 1;
    },
    // the engine has no `hint` dependency any more; a spy is passed anyway to prove it never raises one
    ...({ hint: (h: unknown) => out.hints.push(h) } as object),
    dataDir,
    log: { warn() {}, info() {} },
    clock,
    cfg,
  });
  const sent: Array<{ tab: string; cmd: string; args: any }> = [];
  const add = (conn: string, tabId: number, reply: (cmd: string) => CommandResult = () => ({ ok: true })) => {
    engine.addConn(conn);
    const key = engine.upsertTab(conn, tabId, async (cmd, args) => {
      sent.push({ tab: `${conn}:${tabId}`, cmd, args });
      return reply(cmd);
    });
    return key;
  };
  return { clock, engine, out, sent, add, dataDir };
}

describe('Throttle (fast slice)', () => {
  test('leading + trailing at most once per interval; the last value always goes out', () => {
    const c = new FakeClock();
    let n = 0;
    const th = new Throttle(250, () => n++, c);
    for (let i = 0; i < 50; i++) {
      th.poke();
      c.advance(20); // 50 pokes over 1 s
    }
    assert.ok(n >= 3 && n <= 5, `ran ${n} times in 1 s`);
    c.advance(300);
    assert.ok(n <= 6);
    const before = n;
    th.poke();
    th.poke();
    assert.equal(n, before + 1, 'idle poke runs immediately, the second is queued');
    c.advance(300);
    assert.equal(n, before + 2);
  });
});

describe('MediaEngine: slices', () => {
  test('no extension: connected false, no tab, actions explain why', async () => {
    const h = harness();
    assert.equal(h.out.state.connected, false);
    assert.equal(h.out.state.tab, null);
    assert.equal(h.out.slices.pos, null);
    for (const r of [await h.engine.command('toggle', {}), await h.engine.loop({}), h.engine.save({})]) {
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'no-extension');
    }
  });

  test('connected without a video says so', async () => {
    const h = harness();
    h.engine.addConn('e1');
    assert.equal(h.out.state.connected, true);
    assert.equal(h.out.state.tab, null);
    assert.equal((await h.engine.command('play', {})).reason, 'no-video');
  });

  test('slow slice carries identity, chapters, flags and caption meta; the fast slice stays small', () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setCaptions(k, CAP_OK, mkLines(3600));
    h.engine.setTick(k, tick({ pos: 100 }));
    h.clock.advance(300); // the first tick after a tab change waits out the throttle interval
    const tab = h.out.state.tab;
    assert.equal(tab.title, 'A [test] video');
    assert.equal(tab.chapters.length, 2);
    assert.equal(tab.caption.total, 3600);
    assert.equal(tab.caption.state, 'ok');
    assert.deepEqual(tab.can, CAPS);
    assert.ok(JSON.stringify(h.out.state).length < 2000, 'no caption text in the slow slice');
    const pos = h.out.slices.pos;
    assert.equal(pos.pos, 100);
    assert.equal(pos.playing, true);
    assert.ok(JSON.stringify(pos).length < 250);
    const win = h.out.slices.lines;
    assert.equal(win.total, 3600);
    assert.ok(win.lines.length <= 120);
    assert.ok(JSON.stringify(win).length < 16 * 1024);
    assert.ok(win.from <= 33 && win.from + win.lines.length > 33, 'window contains the playhead line (index 33)');
  });

  test('fast slice is throttled to 4/s while the tick stream is faster', () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.out.writes.pos = 0;
    for (let i = 0; i < 100; i++) {
      h.engine.setTick(k, tick({ pos: 10 + i * 0.05 }));
      h.clock.advance(10); // 100 ticks in 1 s
    }
    h.clock.advance(300);
    assert.ok(h.out.writes.pos! <= 6, `pos slice written ${h.out.writes.pos} times`);
    assert.ok(Math.abs(h.out.slices.pos.pos - (10 + 99 * 0.05)) < 0.001, 'last tick delivered');
  });

  test('the window only recentres near its edge; far seeks recentre; paging returns more', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setCaptions(k, CAP_OK, mkLines(3000));
    h.engine.setTick(k, tick({ pos: 300, playing: false })); // line 100
    const r1 = h.out.slices.lines.rev;
    h.engine.setTick(k, tick({ pos: 330, playing: false })); // line 110, still well inside
    assert.equal(h.out.slices.lines.rev, r1, 'no rebuild while inside');
    h.clock.advance(500);
    h.engine.setTick(k, tick({ pos: 600, playing: false })); // line 200, outside
    h.clock.advance(500);
    const w = h.out.slices.lines;
    assert.ok(w.rev > r1);
    assert.ok(w.from <= 200 && w.from + w.lines.length > 200);
    const p = h.engine.lines({ from: 1000, count: 70, key: k }) as any;
    assert.equal(p.ok, true);
    assert.equal(p.lines.length, 70);
    assert.equal(p.from, 1000);
    assert.equal(p.total, 3000);
    assert.equal((h.engine.lines({ from: 0, count: 10, key: 'other' }) as any).reason, 'changed');
  });

  test('a new video in the tab resets captions, loop and window', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setCaptions(k, CAP_OK, mkLines(100));
    h.engine.setTick(k, tick());
    await h.engine.loop({ mode: 'current' });
    assert.ok(h.out.slices.pos.loop);
    h.engine.setMeta(k, meta({ videoId: 'zzzzzzzzzzz', title: 'Other' }));
    assert.equal(h.out.state.tab.caption.state, 'loading');
    assert.equal(h.out.state.tab.caption.total, 0);
    assert.equal(h.out.slices.lines, null);
    assert.equal(h.out.slices.pos, null);
    h.engine.setMeta(k, meta({ videoId: 'zzzzzzzzzzz', title: 'Other (renamed)' }));
    assert.equal(h.out.state.tab.caption.state, 'loading', 'same video id keeps the state');
  });
});

describe('MediaEngine: commands', () => {
  test('transport commands reach the source and update the slice at once', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setTick(k, tick({ pos: 50, playing: true }));
    assert.equal((await h.engine.command('pause', {})).ok, true);
    assert.equal(h.sent.at(-1)!.cmd, 'pause');
    assert.equal(h.out.state.tabs[0].playing, false);
    await h.engine.command('rate', { value: 9 });
    assert.deepEqual(h.sent.at(-1), { tab: k, cmd: 'rate', args: { value: 2 } });
    await h.engine.command('volume', { value: 0.4 });
    assert.deepEqual(h.sent.at(-1)!.args, { value: 0.4 });
    await h.engine.command('mute', {});
    assert.deepEqual(h.sent.at(-1)!.args, { on: true });
    await h.engine.command('captions', { on: false });
    assert.deepEqual(h.sent.at(-1), { tab: k, cmd: 'captions', args: { on: false } });
    await h.engine.command('seekBy', { by: -10 });
    assert.deepEqual(h.sent.at(-1)!.args, { to: 40 });
    await h.engine.command('chapter', { index: 1 });
    assert.deepEqual(h.sent.at(-1)!.args, { to: 600 });
    await h.engine.command('next', {});
    assert.equal(h.sent.at(-1)!.cmd, 'next');
    assert.equal((await h.engine.command('seek', { to: 'x' })).reason, 'bad-args');
    assert.equal((await h.engine.command('rate', { value: 'x' })).reason, 'bad-args');
  });

  test('seek clamps to the duration; failures are reported, not thrown', async () => {
    const h = harness();
    const k = h.add('e1', 7, (cmd) => (cmd === 'seek' ? { ok: false, error: 'timeout' } : { ok: true }));
    h.engine.setMeta(k, meta({ duration: 100 }));
    h.engine.setTick(k, tick());
    const r = await h.engine.command('seek', { to: 5000 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'timeout');
    assert.equal(h.sent.at(-1)!.args.to, 99.75);
  });

  test('never seeks during an ad; capability flags are honoured', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta({ can: { ...CAPS, next: false } }));
    h.engine.setTick(k, tick({ ad: true }));
    const n = h.sent.length;
    for (const [name, args] of [['seek', { to: 5 }], ['seekBy', { by: 10 }], ['chapter', { index: 1 }]] as const) assert.equal((await h.engine.command(name, args)).reason, 'ad');
    assert.equal((await h.engine.loop({ mode: 'auto' })).reason, 'ad');
    assert.equal(h.sent.length, n, 'nothing was sent');
    assert.equal((await h.engine.command('play', {})).ok, true, 'play/pause still allowed');
    h.engine.setTick(k, tick({ ad: false }));
    assert.equal((await h.engine.command('next', {})).reason, 'unsupported');
  });

  test('back: remembers where a jump started, a jog burst keeps the first origin, pressing again swaps', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setTick(k, tick({ pos: 100, playing: false }));
    assert.equal(h.out.state.back, null);
    await h.engine.command('seek', { to: 500 });
    assert.equal(h.out.state.back.pos, 100);
    assert.equal(h.out.state.back.label, '1:40');
    // continuing the same gesture (jog) must not overwrite the origin
    h.clock.advance(150);
    await h.engine.command('seek', { to: 520 });
    h.clock.advance(150);
    await h.engine.command('seek', { to: 560 });
    assert.equal(h.out.state.back.pos, 100);
    const r = (await h.engine.command('back', {})) as any;
    assert.equal(r.ok, true);
    assert.deepEqual(h.sent.at(-1)!.args, { to: 100 });
    assert.equal(h.out.state.back.pos, 560, 'swapped');
    // small hops are not worth undoing
    h.clock.advance(5000);
    await h.engine.command('seekBy', { by: 1 });
    assert.equal(h.out.state.back.pos, 560);
    // expires
    h.clock.advance(121_000);
    assert.equal(h.out.state.back, null);
    assert.equal((await h.engine.command('back', {})).reason, 'nothing');
  });

  test('back survives only for its own tab and video', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setTick(k, tick({ pos: 100, playing: false }));
    await h.engine.command('seek', { to: 500 });
    assert.ok(h.out.state.back);
    h.engine.setMeta(k, meta({ videoId: 'newvideo1234' }));
    assert.equal(h.out.state.back, null);
  });
});

describe('MediaEngine: loop a line', () => {
  function withLines() {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setCaptions(k, CAP_OK, mkLines(100)); // line i: [3i, 3i+2.5]
    return { h, k };
  }

  test('auto: just after a line began loops the previous one; deep inside loops the current one', async () => {
    const { h, k } = withLines();
    h.engine.setTick(k, tick({ pos: 31.2 })); // line 10 starts at 30, we are 1.2 s in -> current
    let r = (await h.engine.loop({ mode: 'auto' })) as any;
    assert.equal(r.line, 10);
    assert.equal(r.from, 29.85);
    assert.equal(r.to, 32.75);
    const cmds = h.sent.map((s) => s.cmd);
    assert.deepEqual(cmds.slice(-2), ['loop', 'seek'], 'loop is installed, then the playhead goes to its start');
    assert.deepEqual(h.sent.at(-2)!.args, { a: 29.85, b: 32.75 });
    assert.deepEqual(h.out.slices.pos.loop, { a: 29.85, b: 32.75, line: 10 });
    h.engine.setTick(k, tick({ pos: 60.4 })); // 0.4 s into line 20
    r = (await h.engine.loop({ mode: 'auto' })) as any;
    assert.equal(r.line, 19, 'the sentence that just finished');
  });

  test("'current' / 'last' / explicit line / explicit A-B", async () => {
    const { h, k } = withLines();
    h.engine.setTick(k, tick({ pos: 31.2 }));
    assert.equal(((await h.engine.loop({ mode: 'current' })) as any).line, 10);
    assert.equal(((await h.engine.loop({ mode: 'last' })) as any).line, 9);
    assert.equal(((await h.engine.loop({ line: 4 })) as any).line, 4);
    assert.equal((await h.engine.loop({ line: 4000 })).reason, 'bad-args');
    const ab = (await h.engine.loop({ from: 5, to: 9 })) as any;
    assert.deepEqual([ab.from, ab.to, ab.line], [5, 9, null]);
    assert.equal((await h.engine.loop({ from: 5, to: 5.1 })).reason, 'bad-args');
  });

  test('without captions only an explicit A-B loop works', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setTick(k, tick());
    assert.equal((await h.engine.loop({ mode: 'auto' })).reason, 'no-captions');
    assert.equal(((await h.engine.loop({ from: 1, to: 4 })) as any).ok, true);
  });

  test('unloop and any manual seek end the loop', async () => {
    const { h, k } = withLines();
    h.engine.setTick(k, tick({ pos: 31.2 }));
    await h.engine.loop({ mode: 'current' });
    await h.engine.unloop();
    assert.deepEqual(h.sent.at(-1), { tab: k, cmd: 'loop', args: { clear: true } });
    assert.equal(h.out.slices.pos.loop, null);
    await h.engine.loop({ mode: 'current' });
    await h.engine.command('seekBy', { by: 10 });
    h.clock.advance(300);
    assert.equal(h.out.slices.pos.loop, null);
  });

  test('the host follows the source when it gives the loop up (user moved away in the browser)', async () => {
    const { h, k } = withLines();
    h.engine.setTick(k, tick({ pos: 31.2 }));
    await h.engine.loop({ mode: 'current' });
    h.engine.setTick(k, tick({ pos: 31.0, loop: false }));
    h.clock.advance(300);
    assert.ok(h.out.slices.pos.loop, 'a tick right after setting it is not trusted yet');
    h.clock.advance(1600);
    h.engine.setTick(k, tick({ pos: 200, loop: false }));
    h.clock.advance(300);
    assert.equal(h.out.slices.pos.loop, null);
  });

  test("the host enforces the loop from ticks when the source cannot (can.loop false)", async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta({ can: { ...CAPS, loop: false } }));
    h.engine.setCaptions(k, CAP_OK, mkLines(100));
    h.engine.setTick(k, tick({ pos: 31.2 }));
    await h.engine.loop({ mode: 'current' });
    const n = h.sent.length;
    h.engine.setTick(k, tick({ pos: 32.0 }));
    assert.equal(h.sent.length, n, 'still inside');
    h.engine.setTick(k, tick({ pos: 32.9 }));
    assert.deepEqual(h.sent.at(-1), { tab: k, cmd: 'seek', args: { to: 29.85 } });
    // and not when the source enforces it
    const h2 = harness();
    const k2 = h2.add('e1', 7);
    h2.engine.setMeta(k2, meta());
    h2.engine.setCaptions(k2, CAP_OK, mkLines(100));
    h2.engine.setTick(k2, tick({ pos: 31.2 }));
    await h2.engine.loop({ mode: 'current' });
    const n2 = h2.sent.length;
    h2.engine.setTick(k2, tick({ pos: 33.5 }));
    assert.equal(h2.sent.length, n2);
  });
});

describe('MediaEngine: save this moment', () => {
  test('appends Markdown with time, caption context, title and a t= link', async () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setCaptions(k, CAP_OK, mkLines(100));
    h.engine.setTick(k, tick({ pos: 754.4, playing: false })); // line 251? no: i=251 -> 753
    const r = h.engine.save({ note: 'check this later' }) as any;
    assert.equal(r.ok, true);
    assert.equal(r.label, '12:34');
    assert.equal(r.file, 'moments.md');
    assert.equal(r.url, 'https://www.youtube.com/watch?v=abc123XYZ_-&t=754s');
    const first = readFileSync(join(h.dataDir, 'moments.md'), 'utf8');
    assert.ok(first.startsWith('# 저장한 순간\n\n'));
    assert.match(first, /^- \*\*12:34\*\* · \[A \\\[test\\\] video\]\(https:\/\/www\.youtube\.com\/watch\?v=abc123XYZ_-&t=754s\) · Some Channel · 저장 \d{4}-\d\d-\d\d \d\d:\d\d$/m);
    // 100 lines only reach 297 s; the playhead is past the last one, so context is the last line
    assert.match(first, /> \*\*line 99\*\*/);
    assert.match(first, /> line 98/);
    assert.match(first, /- 메모: check this later/);
    h.engine.setTick(k, tick({ pos: 31.2, playing: false }));
    h.engine.save({});
    const second = readFileSync(join(h.dataDir, 'moments.md'), 'utf8');
    assert.equal(second.split('# 저장한 순간').length, 2, 'header written once');
    assert.equal(second.split('\n- **').length, 3, 'two entries');
    assert.match(second, /  > line 9\n  > \*\*line 10\*\*\n  > line 11\n/);
    assert.match(second, /\*\*0:31\*\*/);
  });

  test('works without captions and without a video id', () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta({ videoId: null, url: 'https://www.youtube.com/watch?v=q#frag', title: '', channel: '' }));
    h.engine.setTick(k, tick({ pos: 3725, playing: false }));
    const r = h.engine.save({}) as any;
    assert.equal(r.ok, true);
    assert.equal(r.captioned, false);
    assert.equal(r.label, '1:02:05');
    const txt = readFileSync(join(h.dataDir, 'moments.md'), 'utf8');
    assert.match(txt, /\*\*1:02:05\*\* · \[제목 없음\]\(https:\/\/www\.youtube\.com\/watch\?v=q&t=3725s\)/);
    assert.ok(!txt.includes('>'));
  });

  test('formatMoment is stable', () => {
    const s = formatMoment({ videoId: 'abcdefghijk', url: '', title: 'T', channel: '', pos: 61, context: { before: [1, 2, 'a'], at: [3, 4, 'b'], after: null }, when: new Date(2026, 10, 22, 9, 5) });
    assert.equal(s, '- **1:01** · [T](https://www.youtube.com/watch?v=abcdefghijk&t=61s) · 저장 2026-11-22 09:05\n  > a\n  > **b**\n');
  });
});

describe('MediaEngine: no director hint', () => {
  test('playing, pausing, resuming and losing the extension never raise a hint (the tablet does not switch to Watch)', () => {
    const h = harness();
    const k = h.add('e1', 7);
    h.engine.setMeta(k, meta());
    h.engine.setTick(k, tick({ playing: true }));
    h.engine.setTick(k, tick({ playing: true, pos: 13 }));
    h.engine.setTick(k, tick({ playing: false }));
    h.clock.advance(120_000);
    h.engine.setTick(k, tick({ playing: true }));
    assert.ok(h.out.state.tab, 'the tab is live');
    assert.equal(h.engine.debug().active, k, 'and active');
    h.engine.removeConn('e1');
    assert.equal(h.out.state.connected, false);
    assert.deepEqual(h.out.hints, []);
  });
});

describe('MediaEngine: several tabs and connections', () => {
  test('active = most recently playing; commands go there; manual pick holds until another tab starts', async () => {
    const h = harness();
    const a = h.add('e1', 1);
    const b = h.add('e1', 2);
    const c = h.add('e2', 9);
    for (const [k, title] of [[a, 'A'], [b, 'B'], [c, 'C']] as const) h.engine.setMeta(k, meta({ title, videoId: 'vid_' + title + '_xxxx' }));
    h.engine.setTick(a, tick({ playing: true }));
    h.clock.advance(1000);
    h.engine.setTick(b, tick({ playing: true }));
    h.engine.setTick(a, tick({ playing: false }));
    assert.equal(h.out.state.tab.key, b);
    assert.equal(h.out.state.extensions, 2);
    assert.deepEqual(h.out.state.tabs.map((t: any) => [t.title, t.playing, t.active]), [['A', false, false], ['B', true, true], ['C', false, false]]);
    await h.engine.command('pause', {});
    assert.equal(h.sent.at(-1)!.tab, b);
    // pick another tab by hand
    assert.equal((h.engine.selectTab({ key: c }) as any).ok, true);
    assert.equal(h.out.state.tab.key, c);
    await h.engine.command('toggle', {});
    assert.equal(h.sent.at(-1)!.tab, c);
    assert.equal((h.engine.selectTab({ key: 'nope' }) as any).reason, 'gone');
    // a different tab starting to play takes over
    h.clock.advance(1000);
    h.engine.setTick(a, tick({ playing: true }));
    assert.equal(h.out.state.tab.key, a);
    // dropping a connection removes only its tabs
    h.engine.removeConn('e1');
    assert.equal(h.out.state.tab.key, c);
    assert.equal(h.out.state.tabs.length, 1);
    assert.equal(h.out.state.connected, true);
    h.engine.removeTab(c);
    assert.equal(h.out.state.tab, null);
  });

  test('each tab keeps its own captions and the window follows the active one', () => {
    const h = harness();
    const a = h.add('e1', 1);
    const b = h.add('e1', 2);
    h.engine.setMeta(a, meta({ videoId: 'aaaaaaaaaaa' }));
    h.engine.setMeta(b, meta({ videoId: 'bbbbbbbbbbb' }));
    h.engine.setCaptions(a, CAP_OK, [[0, 1, 'from A']]);
    h.engine.setCaptions(b, CAP_OK, [[0, 1, 'from B'], [2, 3, 'B again']]);
    h.engine.setTick(a, tick({ playing: true }));
    assert.equal(h.out.slices.lines.lines[0][2], 'from A');
    h.clock.advance(100);
    h.engine.setTick(b, tick({ playing: true }));
    assert.equal(h.out.slices.lines.lines[0][2], 'from B');
    assert.equal(h.out.slices.lines.total, 2);
  });
});
