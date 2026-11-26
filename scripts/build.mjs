#!/usr/bin/env node
/*
 * Build: host (tsc → dist/src, dist/test) and client (ES5 bundle + CSS).
 *
 *   node scripts/build.mjs            host + client + check:es5
 *   node scripts/build.mjs --host     host only
 *   node scripts/build.mjs --client   client only (+ check:es5)
 *   --dev                             client without minification
 *   --out <dir>                       client into <dir> instead of dist/client (preview; not served to the tablet)
 *
 * Client pipeline (esbuild cannot lower to ES5):
 *   1. tsc -p tsconfig.client.json   → dist/.client-tsc  (ES5 syntax, ES modules)
 *   2. esbuild bundle (iife, target es5)  → dist/client/app.js
 *   3. CSS: core/*.css then surfaces/<id>/*.css, `$token` → tokens.json,
 *      -webkit- prefixes for flexbox/transform/transition → dist/client/app.css
 *   4. check-es5 on the result
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, gzipSync } from 'node:zlib';
import { build as esbuild } from 'esbuild';
import { checkCss, checkJs, checkSourceColors, polyfillsIn } from './check-es5.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
// --out <dir>: write the client somewhere else (a preview). The live server serves dist/client to the real
// tablet on every build, so unfinished work is built with --out and looked at through ASSETS_DIR=<dir>.
const outArgAt = process.argv.indexOf('--out');
const clientOut = outArgAt >= 0 && process.argv[outArgAt + 1] ? process.argv[outArgAt + 1] : 'dist/client';
const doHost = args.has('--host') || !args.has('--client');
const doClient = args.has('--client') || !args.has('--host');
const dev = args.has('--dev');
const TSC = join(root, 'node_modules/typescript/bin/tsc');

function tsc(project) {
  try {
    execFileSync(process.execPath, [TSC, '-p', join(root, project)], { stdio: 'inherit', cwd: root });
  } catch {
    console.error(`빌드 실패: tsc -p ${project}`);
    process.exit(1);
  }
}

export function buildHost() {
  rmSync(join(root, 'dist/src'), { recursive: true, force: true });
  rmSync(join(root, 'dist/test'), { recursive: true, force: true });
  tsc('tsconfig.json');
  console.log('호스트 빌드 완료: dist/src, dist/test');
}

// ---------------------------------------------------------------- CSS

const PREFIX_PROPS = new Set([
  'flex', 'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'flex-flow',
  'align-items', 'align-self', 'align-content', 'justify-content', 'order',
  'transform', 'transform-origin', 'transition', 'transition-property', 'user-select',
]);

export function prefixCss(css) {
  return css.replace(/\{([^{}]*)\}/g, (_m, body) => {
    const decls = body.split(';').map((d) => d.trim()).filter(Boolean);
    const out = [];
    for (const d of decls) {
      const i = d.indexOf(':');
      if (i < 0) { out.push(d); continue; }
      const prop = d.slice(0, i).trim().toLowerCase();
      const value = d.slice(i + 1).trim();
      if (prop === 'display' && /^(inline-)?flex$/.test(value)) {
        out.push(`display:-webkit-${value}`);
      } else if (PREFIX_PROPS.has(prop)) {
        const has = decls.some((x) => x.trim().toLowerCase().startsWith(`-webkit-${prop}:`));
        if (!has) out.push(`-webkit-${prop}:${value.replace(/\btransform\b/g, '-webkit-transform')}`);
      }
      out.push(`${prop}:${value}`);
    }
    return '{' + out.join(';') + '}';
  });
}

export function resolveTokens(css, tokens, file) {
  return css.replace(/\$([a-z][a-z0-9-]*)/gi, (m, name) => {
    if (!Object.prototype.hasOwnProperty.call(tokens, name)) {
      throw new Error(`알 수 없는 디자인 토큰 ${m} (${file})`);
    }
    return tokens[name];
  });
}

// layout.css (shared line policies) before shell.css before anything else: later rules may refine them.
const CORE_ORDER = (f) => (f === 'layout.css' ? 0 : f === 'shell.css' ? 1 : 2);

/** *.css in a surface folder, then in its subfolders (e.g. ambient/faces/<id>.css), each level sorted. */
function cssIn(dir) {
  const out = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const e of entries.filter((x) => x.isFile() && x.name.endsWith('.css')).sort((a, b) => a.name.localeCompare(b.name))) out.push(join(dir, e.name));
  for (const e of entries.filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) out.push(...cssIn(join(dir, e.name)));
  return out;
}

function cssFiles() {
  const core = join(root, 'src/client/core');
  const files = readdirSync(core).filter((f) => f.endsWith('.css')).sort((a, b) => CORE_ORDER(a) - CORE_ORDER(b) || a.localeCompare(b)).map((f) => join(core, f));
  const surf = join(root, 'src/client/surfaces');
  for (const id of readdirSync(surf).sort()) {
    const dir = join(surf, id);
    if (!statSync(dir).isDirectory()) continue;
    files.push(...cssIn(dir));
  }
  return files;
}

// ---------------------------------------------------------------- themes
//
// Colours live in theme-dark.json / theme-light.json (identical key sets).
// The dark palette is the default; every declaration that uses a colour token
// is repeated for light under `html.rz-light`, so one stylesheet serves both
// and the theme switch is a class on <html> (no custom properties: Safari 9/12).

export const LIGHT_ROOT = 'html.rz-light';

/** Validate the two palettes; returns {dark, light}. Throws with a Korean message. */
export function checkThemes(dark, light, base = {}) {
  const dk = Object.keys(dark).sort();
  const lk = Object.keys(light).sort();
  const missingInLight = dk.filter((k) => !lk.includes(k));
  const missingInDark = lk.filter((k) => !dk.includes(k));
  if (missingInLight.length || missingInDark.length) {
    throw new Error(`테마 키가 다릅니다. light에 없음: [${missingInLight.join(', ')}] dark에 없음: [${missingInDark.join(', ')}]`);
  }
  for (const k of dk) {
    if (!k.startsWith('color-')) throw new Error(`테마 파일에는 color-* 토큰만 둡니다: ${k}`);
    if (Object.prototype.hasOwnProperty.call(base, k)) throw new Error(`tokens.json과 테마가 같은 키를 가집니다: ${k}`);
    // Every colour must differ between palettes: this keeps the generated light
    // overrides in the same cascade order as the dark rules (see below).
    // The flip-clock card is one physical object: it looks the same in both themes, so its colours are identical
    // (they appear only in the Ambient clock rules: no light override is generated and no cascade can conflict).
    if (dark[k] === light[k] && !/^color-flip-(lo|hi|num|sec|seam|line|hinge)$/.test(k)) throw new Error(`밝은/어두운 팔레트의 ${k} 값이 같습니다 (${dark[k]}). 캐스케이드 순서를 지키려면 서로 달라야 합니다.`);
  }
}

/** Split a CSS string into top-level [prelude, body] blocks. */
function blocks(css) {
  const out = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    out.push([css.slice(i, open).trim(), css.slice(open + 1, j - 1)]);
    i = j;
  }
  return out;
}

function lightSelector(sel) {
  return sel.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    if (x === 'html') return LIGHT_ROOT;
    if (x === 'body') return `${LIGHT_ROOT} body`;
    return `${LIGHT_ROOT} ${x}`;
  }).join(',');
}

/**
 * For shorthands that end in a colour token (`border: 3px solid $color-ink`,
 * `background: $color-bg`), emit only the colour longhand. A full shorthand
 * repeated under `html.rz-light` would also reset width/style and, being more
 * specific, beat unrelated rules such as `.ag-back { border-width: 0 3px 0 0 }`.
 */
function colorOnly(decl, theme, file) {
  const m = /^(border(?:-top|-right|-bottom|-left)?|outline|background)\s*:\s*(.*?)\s*\$([a-z][a-z0-9-]*)\s*$/i.exec(decl);
  if (!m) return null;
  const [, prop, rest, token] = m;
  if (prop === 'background' && rest) return null;
  return `${prop}-color:${resolveTokens('$' + token, theme, file)}`;
}

/**
 * Light-theme override rules for a CSS source that still contains `$token`s.
 * Only declarations that mention a colour token and resolve differently are
 * emitted; @media blocks are preserved.
 */
export function lightOverrides(src, dark, light, file = '') {
  let out = '';
  for (const [prelude, body] of blocks(src)) {
    if (prelude.startsWith('@media')) {
      const inner = lightOverrides(body, dark, light, file);
      if (inner) out += `${prelude}{${inner}}`;
      continue;
    }
    if (prelude.startsWith('@')) continue;
    const decls = [];
    for (const d of body.split(';').map((x) => x.trim()).filter(Boolean)) {
      const tokens = [...d.matchAll(/\$([a-z][a-z0-9-]*)/gi)].map((m) => m[1]);
      if (!tokens.some((t) => Object.prototype.hasOwnProperty.call(dark, t))) continue;
      const a = resolveTokens(d, dark, file);
      const b = resolveTokens(d, light, file);
      if (a !== b) decls.push(colorOnly(d, light, file) ?? b);
    }
    if (decls.length) out += `${lightSelector(prelude)}{${decls.join(';')}}\n`;
  }
  return out;
}

export function checkCssSources(files) {
  const problems = [];
  for (const f of files) problems.push(...checkSourceColors(readFileSync(f, 'utf8'), relative(root, f)));
  return problems;
}

function buildCss() {
  const core = join(root, 'src/client/core');
  const readJson = (n) => JSON.parse(readFileSync(join(core, n), 'utf8'));
  const base = readJson('tokens.json');
  const darkTheme = readJson('theme-dark.json');
  const lightTheme = readJson('theme-light.json');
  try {
    checkThemes(darkTheme, lightTheme, base);
  } catch (err) {
    console.error('빌드 실패: ' + err.message);
    process.exit(1);
  }
  const files = cssFiles();
  const colorProblems = checkCssSources(files);
  if (colorProblems.length) {
    console.error(`빌드 실패: CSS 소스에 리터럴 색이 있습니다 (${colorProblems.length}건). 시맨틱 토큰($color-*)을 쓰세요.`);
    for (const p of colorProblems) console.error('  - ' + p);
    process.exit(1);
  }
  const dark = { ...base, ...darkTheme };
  const light = { ...base, ...lightTheme };
  let out = '';
  let lightOut = '';
  for (const f of files) {
    const name = relative(root, f);
    const src = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    out += `/* ${name} */\n` + resolveTokens(src, dark, name) + '\n';
    lightOut += lightOverrides(src, dark, light, name);
  }
  out += '/* light theme: generated overrides */\n' + lightOut;
  out = prefixCss(out);
  if (!dev) out = out.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, '').replace(/\s*([{};,>])\s*/g, '$1').replace(/:\s+/g, ':');
  return out;
}

// ---------------------------------------------------------------- icons
//
// Home-screen icons are drawn here with node:zlib: a flat dark square with the
// "◐" mark (ring + half disc) in the accent colour. No image files in the repo,
// no dependency, a few hundred bytes each after deflate.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const hexRgb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

export function iconPng(size, bgHex, fgHex) {
  const bg = hexRgb(bgHex);
  const fg = hexRgb(fgHex);
  const c = size / 2;
  const R = size * 0.3;
  const w = size * 0.05;
  const r = size * 0.19;
  const cover = (sd) => Math.max(0, Math.min(1, 0.5 - sd)); // 1px antialias
  const raw = Buffer.alloc((size * 3 + 1) * size);
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - c;
      const dy = y + 0.5 - c;
      const d = Math.sqrt(dx * dx + dy * dy);
      const a = Math.max(cover(Math.abs(d - R) - w / 2), cover(Math.max(d - r, dx)));
      for (let k = 0; k < 3; k++) raw[o++] = Math.round(bg[k] + (fg[k] - bg[k]) * a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function writeIcons(outDir) {
  const dark = JSON.parse(readFileSync(join(root, 'src/client/core/theme-dark.json'), 'utf8'));
  const sizes = {};
  for (const size of [180, 192, 512]) {
    const png = iconPng(size, dark['color-bg'], dark['color-accent']);
    writeFileSync(join(outDir, `icon-${size}.png`), png);
    sizes[size] = png.length;
  }
  return sizes;
}

// ---------------------------------------------------------------- client

export async function buildClient() {
  const tmp = join(root, 'dist/.client-tsc');
  const outDir = join(root, clientOut);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  tsc('tsconfig.client.json');

  const result = await esbuild({
    entryPoints: [join(tmp, 'client/main.js')],
    bundle: true,
    format: 'iife',
    target: ['es5'],
    platform: 'browser',
    minify: !dev,
    legalComments: 'inline',
    charset: 'utf8',
    write: false,
    logLevel: 'warning',
  });
  const js = result.outputFiles[0].text;
  const css = buildCss();

  const problems = [...checkJs(js), ...checkCss(css)];
  if (problems.length) {
    console.error(`check:es5 실패 (${problems.length}건):`);
    for (const p of problems) console.error('  - ' + p);
    process.exit(1);
  }

  // Write atomically so a watching server never serves half a file.
  for (const [name, body] of [['app.css', css], ['app.js', js]]) {
    const p = join(outDir, name);
    writeFileSync(p + '.tmp', body);
    renameSync(p + '.tmp', p);
  }
  const icons = writeIcons(outDir);
  const jsGz = gzipSync(js, { level: 9 }).length;
  const cssGz = gzipSync(css, { level: 9 }).length;
  const info = { js: js.length, jsGzip: jsGz, css: css.length, cssGzip: cssGz, gzipBytes: jsGz + cssGz, icons, polyfills: [...polyfillsIn(js)], dev };
  writeFileSync(join(outDir, 'build.json'), JSON.stringify(info, null, 2) + '\n');
  rmSync(tmp, { recursive: true, force: true });
  const kb = (n) => (n / 1024).toFixed(1) + 'KB';
  console.log(`클라이언트 빌드 완료: app.js ${kb(js.length)} (gzip ${kb(jsGz)}), app.css ${kb(css.length)} (gzip ${kb(cssGz)}), 합계 gzip ${kb(jsGz + cssGz)} / 목표 100KB`);
  console.log(`check:es5 통과 (폴리필: ${info.polyfills.length ? info.polyfills.join(', ') : '없음'})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (doHost) buildHost();
  if (doClient) await buildClient();
  if (!existsSync(join(root, 'dist/client/app.js')) && doHost && !doClient) {
    console.log('참고: 클라이언트는 아직 빌드되지 않았습니다 (npm run build).');
  }
}
