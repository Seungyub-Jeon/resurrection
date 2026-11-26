/*
 * `npm run hooks -- <status|print|install|uninstall> [--agent claude|codex|agy] [--apply] [--verbose]`
 *
 * ("코딩 에이전트 연결" in everything people read.) Says in one line per agent
 * what would change, and only writes with --apply; --verbose adds the event
 * list, file paths and the bridge command. A preview ends with a loud "nothing
 * was changed yet" line (people took the preview for the install). Existing hooks and settings are preserved, the file is
 * backed up first and replaced atomically, and a file that cannot be parsed is
 * refused. The status-line snippet is printed, never written.
 *
 * Path overrides (for tests and unusual setups):
 *   --claude-settings <file>  or RESURRECTION_CLAUDE_SETTINGS   (default ~/.claude/settings.json)
 *   --codex-hooks <file>      or RESURRECTION_CODEX_HOOKS       (default $CODEX_HOME/hooks.json or ~/.codex/hooks.json)
 *   --agy-hooks <file>        or RESURRECTION_AGY_HOOKS         (default ~/.gemini/config/hooks.json)
 *   --bridge <file>           bridge script path written into the hooks (default <project>/bridge/resurrection-hook)
 */
import { accessSync, constants, copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfigShapeError,
  INSTALL_AGENTS,
  detectIndent,
  isOurs,
  plan,
  statusLineSnippet,
  type Change,
  type InstallAgent,
} from './modules/agents/install.js';

const here = dirname(fileURLToPath(import.meta.url));
/** dist/src/host → project root */
const DEFAULT_BRIDGE = resolve(here, '..', '..', '..', 'bridge', 'resurrection-hook');

const LABEL: Record<InstallAgent, string> = { claude: 'Claude Code', codex: 'Codex CLI', agy: 'Antigravity' };

interface Args {
  cmd: string;
  agents: InstallAgent[];
  apply: boolean;
  verbose: boolean;
  paths: Record<InstallAgent, { file: string; overridden: boolean }>;
  bridge: string;
}

function usage(code: number): never {
  console.log(`사용법: npm run hooks -- <status|print|install|uninstall> [--agent claude|codex|agy] [--apply] [--verbose]

  코딩 에이전트(Claude Code, Codex, Antigravity)를 Resurrection에 연결하거나 연결을 뺍니다.
  연결하면 태블릿의 Agents 화면에 작업 창과 권한 요청이 보입니다.
  --apply 를 붙이지 않으면 미리보기만 하고 아무것도 바꾸지 않습니다.

  status     지금 연결되어 있는지 보여줍니다.
  install    무엇을 바꿀지 보여줍니다(미리보기). --apply 를 붙이면 실제로 연결합니다(원래 설정은 백업).
  uninstall  Resurrection 연결만 뺄 내용을 보여줍니다. --apply 를 붙이면 실제로 뺍니다.
  print      에이전트 설정에 들어갈 항목(JSON)과 상태줄 코드 조각을 그대로 출력합니다.

  --agent <이름>          한 에이전트만 (claude, codex, agy). 생략하면 셋 다.
  --verbose               이벤트 목록, 설정 파일 위치, 실행할 명령까지 자세히
  --claude-settings <파일>, --codex-hooks <파일>, --agy-hooks <파일>, --bridge <파일>
  -h, --help              이 도움말

  예:
    npm run hooks -- status
    npm run hooks -- install                      (미리보기: 아무것도 바꾸지 않음)
    npm run hooks -- install --apply              (실제로 연결)
    npm run hooks -- uninstall --agent codex --apply`);
  process.exit(code);
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args {
  if (argv.includes('--help') || argv.includes('-h')) usage(0);
  const cmd = argv[0] ?? '';
  if (!['status', 'print', 'install', 'uninstall'].includes(cmd)) usage(cmd ? 2 : 0);
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) {
      console.error(`${name} 다음에 값이 필요합니다.`);
      process.exit(2);
    }
    return v;
  };
  const one = flag('--agent');
  if (one && !INSTALL_AGENTS.includes(one as InstallAgent)) {
    console.error(`알 수 없는 에이전트입니다: ${one} (claude, codex, agy)`);
    process.exit(2);
  }
  const home = homedir();
  const pick = (f: string | undefined, e: string | undefined, d: string) => (f ? { file: resolve(f), overridden: true } : e ? { file: resolve(e), overridden: true } : { file: d, overridden: false });
  return {
    cmd,
    agents: one ? [one as InstallAgent] : INSTALL_AGENTS.slice(),
    apply: argv.includes('--apply'),
    verbose: argv.includes('--verbose') || argv.includes('-v'),
    bridge: resolve(flag('--bridge') ?? DEFAULT_BRIDGE),
    paths: {
      claude: pick(flag('--claude-settings'), env.RESURRECTION_CLAUDE_SETTINGS, join(home, '.claude', 'settings.json')),
      codex: pick(flag('--codex-hooks'), env.RESURRECTION_CODEX_HOOKS, join(env.CODEX_HOME || join(home, '.codex'), 'hooks.json')),
      agy: pick(flag('--agy-hooks'), env.RESURRECTION_AGY_HOOKS, join(home, '.gemini', 'config', 'hooks.json')),
    },
  };
}

interface Loaded {
  exists: boolean;
  text: string;
  doc: unknown;
  error: string | null;
}

function load(file: string): Loaded {
  if (!existsSync(file)) return { exists: false, text: '', doc: undefined, error: null };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { exists: true, text: '', doc: undefined, error: `읽을 수 없습니다: ${(err as Error).message}` };
  }
  if (!text.trim()) return { exists: true, text, doc: undefined, error: null };
  try {
    return { exists: true, text, doc: JSON.parse(text), error: null };
  } catch (err) {
    return { exists: true, text, doc: undefined, error: `JSON으로 읽을 수 없어 건드리지 않습니다: ${(err as Error).message}` };
  }
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Where writes to `file` must go. A symlinked config (dotfiles repo) is followed
 * to its real file so the link survives; a dangling link is refused rather than
 * guessed at (replacing it would silently detach the user's dotfiles).
 */
export function resolveTarget(file: string): { real: string; linked: boolean } {
  let linked = false;
  try {
    linked = lstatSync(file).isSymbolicLink();
  } catch {
    return { real: file, linked: false }; // does not exist yet: a new file
  }
  try {
    return { real: realpathSync(file), linked };
  } catch {
    let to = '?';
    try {
      to = readlinkSync(file);
    } catch {
      /* keep '?' */
    }
    throw new Error(`심볼릭 링크가 가리키는 파일이 없습니다: ${file} → ${to}. 링크를 고치거나 지운 뒤 다시 실행하세요.`);
  }
}

/**
 * Back up (if present) and replace `file` atomically, keeping its mode. A symlink
 * is followed: the temp file, the backup and the replacement all happen next to
 * the real file (same filesystem), so the link itself stays a link.
 * Returns the backup path and the file actually written.
 */
export function writeAtomic(file: string, content: string): { backup: string | null; target: string } {
  const target = resolveTarget(file).real;
  let backup: string | null = null;
  let mode = 0o600;
  if (existsSync(target)) {
    mode = statSync(target).mode & 0o777;
    backup = `${target}.resurrection-backup-${stamp()}`;
    let n = 1;
    while (existsSync(backup)) backup = `${target}.resurrection-backup-${stamp()}-${n++}`;
    copyFileSync(target, backup);
  }
  const tmp = `${target}.rz-tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content, { mode });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* not created */
    }
    throw err;
  }
  return { backup, target };
}

function describe(c: Change, agent: InstallAgent): string {
  const mark = c.kind === 'add' ? '+ 추가' : c.kind === 'update' ? '~ 갱신' : c.kind === 'remove' ? '- 삭제' : '= 그대로';
  const extra = agent === 'agy' ? '' : c.others ? `  (Resurrection 것이 아닌 기존 항목 ${c.others}개는 그대로)` : '';
  const opts = c.opts ? `  [${c.opts}]` : '';
  return `    ${mark}  ${c.event.padEnd(19)} ${c.command}${opts}${extra}`;
}

/** One line for people: what install/uninstall would do (or did) to one agent. */
export function summarize(changes: Change[], remove: boolean, done: boolean): string {
  const n = (k: Change['kind']) => changes.filter((c) => c.kind === k).length;
  const add = n('add');
  const upd = n('update');
  const keep = n('keep');
  const del = n('remove');
  if (remove) {
    if (!del) return '빼낼 Resurrection 연결이 없습니다.';
    return done ? `연결 ${del}개를 뺐습니다(다른 설정은 그대로 두었습니다).` : `연결 ${del}개를 뺍니다(다른 설정은 그대로 둡니다).`;
  }
  if (!add && !upd) return `이미 연결되어 있습니다(${keep}개). 바꿀 것이 없습니다.`;
  if (done) {
    const did = add && upd ? `연결 ${add}개를 추가하고 ${upd}개를 고쳤습니다` : add ? `연결 ${add}개를 추가했습니다` : `연결 ${upd}개를 고쳤습니다`;
    return `${did}(기존 설정은 그대로 두었습니다).`;
  }
  const what = add && upd ? `연결 ${add}개를 추가하고 ${upd}개를 고칩니다` : add ? `연결 ${add}개를 추가합니다` : `연결 ${upd}개를 고칩니다`;
  return `${what}(기존 설정은 그대로 둡니다).`;
}

/** The loud last lines of a preview (people took the preview for the real thing). */
export function previewFooter(cmd: string, only: string): string[] {
  const line = '─'.repeat(56);
  return [line, '  아직 아무것도 바꾸지 않았습니다. 적용하려면:', `    npm run hooks -- ${cmd}${only} --apply`, line];
}

function bridgeProblem(bridge: string): string | null {
  if (!existsSync(bridge)) return `브리지 스크립트가 없습니다: ${bridge}`;
  try {
    accessSync(bridge, constants.X_OK);
  } catch {
    return `브리지 스크립트에 실행 권한이 없습니다: chmod +x ${bridge}`;
  }
  return null;
}

/** Marker of a bridge that signs its requests and checks the server's proof (bridge/resurrection-hook). */
export const BRIDGE_PROTOCOL_MARKER = 'rz-res-v1';

/** Bridge script paths named by our hook commands in an agent config (first word of each command). */
export function installedBridgePaths(doc: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 8 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (isOurs(v)) {
      const p = firstWord(String((v as { command: string }).command));
      if (p) out.add(p);
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(doc, 0);
  return [...out];
}

/** First shell word of a command written by bridgeCommand() (plain or single-quoted). */
export function firstWord(cmd: string): string | null {
  const c = cmd.trimStart();
  if (c.startsWith("'")) {
    let out = '';
    let i = 1;
    for (;;) {
      const j = c.indexOf("'", i);
      if (j < 0) return null;
      out += c.slice(i, j);
      // shellQuote() writes an embedded quote as '\''
      if (c.startsWith("\\''", j + 1)) {
        out += "'";
        i = j + 4;
        continue;
      }
      return out;
    }
  }
  const m = /^\S+/.exec(c);
  return m ? m[0] : null;
}

/** 'new' (signs + checks the server proof), 'old' (sends the secret, trusts any answer) or 'missing'. */
export function bridgeGeneration(path: string): 'new' | 'old' | 'missing' {
  try {
    return readFileSync(path, 'utf8').includes(BRIDGE_PROTOCOL_MARKER) ? 'new' : 'old';
  } catch {
    return 'missing';
  }
}

function run(args: Args): number {
  let failures = 0;
  let oldBridges = 0;
  let pendingPreview = false;
  const v = args.verbose;
  const only = args.agents.length === 1 ? ` --agent ${args.agents[0]}` : '';
  const bp = bridgeProblem(args.bridge);
  if (bp && (args.cmd === 'install' || args.cmd === 'print')) console.log(`주의: ${bp}\n`);

  for (const agent of args.agents) {
    const { file, overridden } = args.paths[agent];
    const name = LABEL[agent];
    let target: { real: string; linked: boolean };
    try {
      target = resolveTarget(file);
    } catch (err) {
      console.log(`${name}: 설정 파일을 건드리지 않았습니다.`);
      console.log(`    이유: ${(err as Error).message}\n`);
      failures++;
      continue;
    }
    const where = `    설정 파일: ${file}${target.linked ? ` (→ 실제 파일 ${target.real})` : ''}`;
    const l = load(file);
    if (l.error) {
      console.log(`${name}: 설정 파일을 건드리지 않았습니다.`);
      console.log(`    이유: ${l.error}`);
      console.log(`${where}\n`);
      failures++;
      continue;
    }
    if (!l.exists && !overridden && !existsSync(dirname(file))) {
      console.log(`${name}: 이 맥에 설치되어 있지 않은 것 같아 건너뜁니다.`);
      if (v) console.log(`    (${dirname(file)} 폴더가 없습니다)`);
      console.log('');
      continue;
    }

    if (args.cmd === 'status') {
      try {
        const p = plan(agent, l.doc, args.bridge);
        const ours = p.changes.filter((c) => c.kind === 'keep').length;
        const total = p.changes.length;
        const outdated = p.changes.filter((c) => c.kind === 'update').length;
        if (!l.exists || (ours === 0 && outdated === 0)) {
          console.log(`${name}: 연결되어 있지 않습니다.`);
          console.log(`    연결하려면: npm run hooks -- install${only} --apply`);
        } else if (ours === total) console.log(`${name}: 연결되어 있습니다(${total}개).`);
        else {
          console.log(`${name}: 일부만 연결되어 있습니다(최신 ${ours}개, 옛 설정 ${outdated}개, 빠진 것 ${total - ours - outdated}개).`);
          console.log(
            outdated && ours === 0 && total - outdated === 0
              ? '    뜻: 연결은 모두 있지만 지금 저장소와 다른 위치나 옛 설정(제한 시간 등)을 가리킵니다.'
              : '    뜻: 일부 연결이 없거나 다른 위치·옛 설정을 가리킵니다. 빠진 것은 태블릿에 보이지 않습니다.',
          );
          console.log(`    다음: npm run hooks -- install${only} 로 바뀔 내용을 보고, --apply 를 붙여 맞추세요.`);
        }
        // Bridges that still send the secret and print any 200 body as a decision (before rz-req-v1).
        for (const b of installedBridgePaths(l.doc)) {
          const gen = bridgeGeneration(b);
          if (gen === 'old') {
            oldBridges++;
            console.log('    옛 버전의 연결 스크립트가 남아 있어, 이 에이전트의 소식이 태블릿에 보이지 않습니다.');
            if (v) {
              console.log(`    옛 브리지: ${b}`);
              console.log('      Resurrection이 진짜인지 확인하지 않고 연결 정보를 보내는 이전 버전입니다(꺼진 Resurrection의 포트를 다른 프로그램이 잡으면 권한 요청이 자동 승인될 수 있음).');
              console.log('      지금 Resurrection은 연결 정보를 그대로 보낸 요청을 받지 않습니다.');
            }
            console.log(`    다음: npm run hooks -- install${only} --apply  (이 저장소의 새 스크립트로 바꿉니다)`);
          } else if (gen === 'missing') {
            console.log('    연결 스크립트 파일이 없습니다(저장소를 옮겼거나 지웠습니다).');
            if (v) console.log(`    없는 파일: ${b}`);
            console.log(`    다음: npm run hooks -- install${only} --apply`);
          }
        }
        if (agent === 'codex' && ours) console.log('    Codex는 Codex 화면의 /hooks에서 새 연결을 신뢰(trust)해야 동작합니다.');
        if (v) {
          console.log(where);
          for (const c of p.changes) console.log(describe(c, agent));
        }
      } catch (err) {
        console.log(`${name}: 설정을 읽지 못했습니다. ${(err as Error).message}`);
        failures++;
      }
      console.log('');
      continue;
    }

    if (args.cmd === 'print') {
      try {
        const p = plan(agent, l.doc, args.bridge);
        console.log(`${name}  ${file}`);
        console.log(JSON.stringify(fragment(agent, p.next), null, 2).replace(/^/gm, '    '));
      } catch (err) {
        console.log(`    거부: ${(err as Error).message}`);
        failures++;
      }
      console.log('');
      continue;
    }

    const remove = args.cmd === 'uninstall';
    let p;
    try {
      p = plan(agent, l.doc, args.bridge, remove);
    } catch (err) {
      console.log(`${name}: 설정 파일을 건드리지 않았습니다.`);
      console.log(`    이유: ${err instanceof ConfigShapeError ? err.message : (err as Error).message}`);
      console.log(`${where}\n`);
      failures++;
      continue;
    }
    if (!p.changed || !args.apply) {
      console.log(`${name}: ${summarize(p.changes, remove, false)}`);
      if (v) {
        console.log(where);
        for (const c of p.changes) console.log(describe(c, agent));
      }
      if (p.changed) pendingPreview = true;
      console.log('');
      continue;
    }
    try {
      const content = JSON.stringify(p.next, null, l.exists ? detectIndent(l.text) : 2) + '\n';
      const { backup, target: written } = writeAtomic(file, content);
      console.log(`${name}: ${summarize(p.changes, remove, true)}`);
      if (backup) console.log(`    원래 설정 백업: ${backup}`);
      // Writing through a symlink is worth saying every time (dotfiles).
      if (target.linked) console.log(`${where}\n    실제 파일: ${written} (링크 ${file}는 그대로)`);
      if (v) {
        if (!target.linked) console.log(where);
        for (const c of p.changes) console.log(describe(c, agent));
      }
      if (agent === 'codex' && !remove) console.log('    Codex를 열고 /hooks에서 새 연결을 신뢰(trust)해야 동작합니다.');
      if (!remove) console.log('    이미 열려 있던 작업 창에는 적용되지 않을 수 있습니다. 새로 연 작업 창부터 보입니다.');
    } catch (err) {
      console.log(`${name}: 저장하지 못했습니다. ${(err as Error).message}`);
      failures++;
    }
    console.log('');
  }

  if (args.cmd === 'status' && oldBridges) {
    console.log('참고: 연결 스크립트를 바꾼 뒤에는 맥의 Resurrection도 같은 버전으로 다시 시작해야 합니다');
    console.log('      (npm start 를 다시 실행하거나, 자동 시작이면 npm run autostart -- install). 확인: npm run doctor');
    console.log('');
  }

  if ((args.cmd === 'print' || (args.cmd === 'install' && v)) && args.agents.includes('claude')) {
    console.log('Claude Code 상태줄 (선택, 직접 추가하세요. 이 명령은 상태줄 스크립트를 고치지 않습니다):');
    console.log(statusLineSnippet(args.bridge).replace(/^/gm, '    '));
    console.log('');
  }

  if (pendingPreview) for (const line of previewFooter(args.cmd, only)) console.log(line);
  else if (args.cmd === 'install' && !args.apply && !v) console.log('자세히 보려면: npm run hooks -- install --verbose');
  return failures ? 1 : 0;
}

/** Only our entries, in the file's own layout (for `print`). */
function fragment(agent: InstallAgent, next: Record<string, unknown>): unknown {
  if (agent === 'agy') return { resurrection: next.resurrection };
  const hooks = (next.hooks ?? {}) as Record<string, Array<{ hooks?: unknown[] }>>;
  const out: Record<string, unknown> = {};
  for (const [ev, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const ours = groups.filter((g) => Array.isArray(g.hooks) && g.hooks.some(isOurs));
    if (ours.length) out[ev] = ours;
  }
  return { hooks: out };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(run(parseArgs(process.argv.slice(2))));
}
