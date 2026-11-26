/*
 * Finding the terminal window that shows a Claude Code background (daemon) session.
 *
 * A background session runs on a pty the daemon made (`claude --bg-pty-host <dir>/pty/<id>.sock …`),
 * so no terminal app owns its TTY. The user watches it from a terminal where a `claude` process is
 * "attached" (`claude attach <id>`, or the conversation that was moved to the background and kept
 * showing in its original terminal). Observed on 2.1.331/2.1.332 (this Mac): that viewer process
 * does not touch the session's pty socket — the daemon does — but it holds a connection to the
 * daemon's control socket `<dir>/control.sock`, and `claude agents --json` does not list it as an
 * interactive session of its own. Nothing outside the daemon says WHICH background session a viewer
 * shows, or whether it is showing one at all (`←` in an attached session goes back to the agent
 * list with the same process). So a viewer found here is good enough to bring its window forward,
 * never to type into.
 *
 * All read-only: `ps` and `lsof` (about 0.1 s on this Mac for every UNIX socket of the user).
 */
import type { ExecOptions, ExecResult } from '../../core/platform/types.js';

export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export type ViewerResult =
  | { kind: 'found'; tty: string; pid: number }
  /** No terminal with a claude process is connected to the session's daemon. */
  | { kind: 'none' }
  /** Several are, and the folder does not single one out. */
  | { kind: 'many'; count: number }
  /** The session is not under a daemon pty host we recognise (or its process is gone). */
  | { kind: 'no-daemon' }
  /** `ps` / `lsof` failed. */
  | { kind: 'error'; message: string };

/** `<dir>/control.sock` from a `--bg-pty-host <dir>/pty/<id>.sock` command line, or null. */
export function daemonControlSocket(hostCommand: string): string | null {
  const m = /(?:^|\s)--bg-pty-host(?:=|\s+)(\S+)\/pty\/[^/\s]+\.sock(?:\s|$)/.exec(hostCommand);
  return m ? `${m[1]}/control.sock` : null;
}

/** macOS reports /tmp paths both ways. */
function samePath(a: string, b: string): boolean {
  const n = (p: string) => (p.startsWith('/private/') ? p.slice('/private'.length) : p);
  return n(a) === n(b);
}

export interface UnixSocketEntry {
  pid: number;
  /** The socket's kernel address (`d` field), e.g. `0x1de5…`. */
  addr: string;
  /** A path (bound/accepted side) or `->0x…` (connected side, naming the peer's address). */
  name: string;
}

/** Parse `lsof -F pdn` output (one field per line: p<pid>, f<fd>, d<addr>, n<name>). */
export function parseLsofUnix(stdout: string): UnixSocketEntry[] {
  const out: UnixSocketEntry[] = [];
  let pid = 0;
  let addr = '';
  for (const line of stdout.split('\n')) {
    const tag = line[0];
    const v = line.slice(1);
    if (tag === 'p') {
      pid = /^\d+$/.test(v) ? Number(v) : 0;
      addr = '';
    } else if (tag === 'f') addr = '';
    else if (tag === 'd') addr = v;
    else if (tag === 'n' && pid && addr) out.push({ pid, addr, name: v });
  }
  return out;
}

/** Pids (other than the daemon's own) connected to the daemon socket at `control`. */
export function controlClients(entries: UnixSocketEntry[], control: string): number[] {
  const server = entries.filter((e) => samePath(e.name, control));
  const addrs = new Set(server.map((e) => e.addr.toLowerCase()));
  const daemonPids = new Set(server.map((e) => e.pid));
  const pids = new Set<number>();
  for (const e of entries) {
    if (!e.name.startsWith('->')) continue;
    if (!addrs.has(e.name.slice(2).toLowerCase())) continue;
    if (!daemonPids.has(e.pid)) pids.add(e.pid);
  }
  return [...pids];
}

/** A daemon-side claude process (pty host, spare, the daemon itself), never a viewer. */
function daemonSide(command: string): boolean {
  return /(^|\s)(--bg-pty-host|bg-pty-host|--bg-spare|bg-spare)(\s|=|$)/.test(command) || /(^|[\s/])claude\s+daemon(\s|$)/.test(command);
}

export interface FindViewerInput {
  /** The background session's own process (`claude … --session-id …` under the pty host). */
  pid: number;
  /** The session's folder, used only to tell several viewers apart. */
  cwd: string | null;
  /** Processes known to run a conversation of their own (interactive sessions): not viewers. */
  exclude: Set<number>;
  signal?: AbortSignal;
}

/** Find the terminal showing a background session. Never throws. */
export async function findViewer(exec: Exec, input: FindViewerInput): Promise<ViewerResult> {
  const run = (cmd: string, args: string[], timeoutMs: number) => exec(cmd, args, { timeoutMs, signal: input.signal });
  try {
    const ppid = (await run('/bin/ps', ['-o', 'ppid=', '-p', String(input.pid)], 2000)).stdout.trim();
    if (!/^\d+$/.test(ppid) || Number(ppid) <= 1) return { kind: 'no-daemon' };
    const host = (await run('/bin/ps', ['-ww', '-o', 'command=', '-p', ppid], 2000)).stdout.trim();
    const control = daemonControlSocket(host);
    if (!control) return { kind: 'no-daemon' };

    const ls = await run('/usr/sbin/lsof', ['-nP', '-U', '-Fpdn'], 4000);
    const clients = controlClients(parseLsofUnix(ls.stdout), control).filter((p) => p !== input.pid && !input.exclude.has(p));
    if (clients.length === 0) return { kind: 'none' };

    // Only a claude process sitting in a terminal (a real TTY) can be what the user is looking at;
    // our own `claude agents --json` poll connects too, but has no TTY.
    const ps = await run('/bin/ps', ['-ww', '-o', 'pid=,tty=,command=', '-p', clients.join(',')], 2000);
    const viewers: Array<{ pid: number; tty: string }> = [];
    for (const line of ps.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const [, pidS, tty, command] = m as unknown as [string, string, string, string];
      if (!/^tty[A-Za-z0-9]{1,10}$/.test(tty)) continue;
      if (daemonSide(command) || !/claude|\/versions\/\d/.test(command)) continue;
      viewers.push({ pid: Number(pidS), tty: '/dev/' + tty });
    }
    if (viewers.length === 0) return { kind: 'none' };
    if (viewers.length === 1) return { kind: 'found', ...viewers[0]! };

    // Several (e.g. a `claude agents` list open in another terminal): the one started in this folder.
    if (input.cwd) {
      const cw = await run('/usr/sbin/lsof', ['-nP', '-a', '-d', 'cwd', '-p', viewers.map((v) => v.pid).join(','), '-Fpn'], 2000);
      const cwdOf = new Map<number, string>();
      let cur = 0;
      for (const line of cw.stdout.split('\n')) {
        if (line[0] === 'p') cur = Number(line.slice(1)) || 0;
        else if (line[0] === 'n' && cur) cwdOf.set(cur, line.slice(1));
      }
      const here = viewers.filter((v) => cwdOf.has(v.pid) && samePath(cwdOf.get(v.pid)!, input.cwd!));
      if (here.length === 1) return { kind: 'found', ...here[0]! };
    }
    return { kind: 'many', count: viewers.length };
  } catch (err) {
    return { kind: 'error', message: (err as Error).message || String(err) };
  }
}
