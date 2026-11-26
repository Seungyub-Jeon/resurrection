#!/usr/bin/env node
/*
 * check-es5: verify the tablet bundle runs on the oldest supported browsers.
 *
 *  (a) Parse dist/client/app.js with acorn at ecmaVersion 5 — any ES2015+
 *      syntax is a hard failure.
 *  (b) Walk the AST and fail on forbidden globals / static methods /
 *      prototype methods (ARCHITECTURE §3) unless the bundle contains a
 *      polyfill marker for that name:  / *! rz-polyfill: Object.assign * /
 *      `Proxy` can never be polyfilled and is always rejected.
 *  (c) Check dist/client/app.css for grid, var(), vh units and env().
 *
 * Usage: node scripts/check-es5.mjs [bundle.js] [bundle.css]
 */
import { parse } from 'acorn';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Globals that must not be referenced (identifier in expression position).
export const FORBIDDEN_GLOBALS = [
  'Promise', 'fetch', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'Proxy', 'Reflect',
  'requestIdleCallback', 'queueMicrotask', 'setImmediate', 'performance',
  'IntersectionObserver', 'ResizeObserver', 'globalThis',
];
// Static members: Object.assign etc.
export const FORBIDDEN_STATICS = [
  'Object.assign', 'Object.values', 'Object.entries', 'Object.fromEntries',
  'Array.from', 'Array.of', 'Number.isNaN', 'Number.isInteger', 'Number.isFinite', 'Number.isSafeInteger', 'Number.parseFloat', 'Number.parseInt',
  'Math.sign', 'Math.trunc', 'Math.cbrt', 'Math.log10', 'Math.log2', 'Math.hypot', 'Math.fround', 'Math.clz32', 'String.raw', 'String.fromCodePoint',
];
// Constructors that old Safari lacks or implements differently: `new Event(...)`, `new CustomEvent(...)` (use document.createEvent).
export const FORBIDDEN_CONSTRUCTORS = ['Event', 'CustomEvent', 'MouseEvent', 'TouchEvent', 'KeyboardEvent', 'URL', 'URLSearchParams', 'FormData'];
// Array-likes that only got .forEach in Safari 10 (NodeList) or never (HTMLCollection, TouchList, DOMTokenList in Safari 9).
const ARRAYLIKE_PROPS = new Set(['childNodes', 'children', 'classList', 'touches', 'changedTouches', 'targetTouches', 'attributes', 'files', 'options']);
const ARRAYLIKE_CALLS = new Set(['querySelectorAll', 'getElementsByTagName', 'getElementsByClassName', 'getElementsByName']);
// Prototype methods detected as `x.<name>(…)` calls.
export const FORBIDDEN_METHODS = [
  'find', 'findIndex', 'includes', 'startsWith', 'endsWith', 'padStart', 'padEnd',
  'repeat', 'fill', 'flat', 'flatMap', 'trimStart', 'trimEnd', 'at',
  // DOM methods missing before Safari 10 / Android 5 (use core/dom helpers: detach, h, append, ...)
  'remove', 'append', 'prepend', 'before', 'after', 'replaceWith', 'closest', 'matches', 'toggleAttribute',
];
const NEVER_POLYFILLABLE = new Set(['Proxy']);
const GLOBAL_OBJECTS = new Set(['window', 'self', 'global']);

export function polyfillsIn(code) {
  const out = new Set();
  const re = /\/\*!\s*rz-polyfill:\s*([A-Za-z0-9_.]+)\s*\*\//g;
  let m;
  while ((m = re.exec(code))) out.add(m[1]);
  return out;
}

function lineCol(code, pos) {
  let line = 1, col = 1;
  for (let i = 0; i < pos && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) { line++; col = 1; } else col++;
  }
  return `${line}:${col}`;
}

/** Returns a list of human-readable problems (empty = OK). */
export function checkJs(code) {
  const problems = [];
  let ast;
  try {
    ast = parse(code, { ecmaVersion: 5, sourceType: 'script', locations: false });
  } catch (err) {
    problems.push(`ES5 문법이 아님: ${err.message}`);
    return problems;
  }
  const polyfilled = polyfillsIn(code);
  const allowed = (name) => polyfilled.has(name) && !NEVER_POLYFILLABLE.has(name);
  const globals = new Set(FORBIDDEN_GLOBALS);
  const statics = new Set(FORBIDDEN_STATICS);
  const methods = new Set(FORBIDDEN_METHODS);
  const seen = new Set();
  const report = (name, node, kind) => {
    const key = `${kind}:${name}`;
    if (seen.has(key + node.start)) return;
    seen.add(key + node.start);
    problems.push(`금지된 ${kind} 사용: ${name} (위치 ${lineCol(code, node.start)})`);
  };

  const walk = (node, parent, parentKey) => {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'FunctionDeclaration': {
        // ES5 only allows function declarations at program/function-body level.
        // Pre-ES2015 V8 (Android 4.4) throws on them inside blocks in strict mode.
        const ok = parent && (parent.type === 'Program' || (parent.type === 'BlockStatement' && parent.__fnBody));
        if (!ok) problems.push(`블록 안의 함수 선언 (위치 ${lineCol(code, node.start)})`);
        break;
      }
      case 'Identifier': {
        const isPropKey =
          (parent && parent.type === 'MemberExpression' && parentKey === 'property' && !parent.computed) ||
          (parent && parent.type === 'Property' && parentKey === 'key' && !parent.computed) ||
          (parent && (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement'));
        if (!isPropKey && globals.has(node.name) && !allowed(node.name)) report(node.name, node, '전역');
        break;
      }
      case 'NewExpression': {
        if (node.callee.type === 'Identifier' && FORBIDDEN_CONSTRUCTORS.indexOf(node.callee.name) >= 0 && !allowed(node.callee.name)) report(`new ${node.callee.name}()`, node, '생성자');
        break;
      }
      case 'CallExpression': {
        const c = node.callee;
        if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
          // window.scrollTo({ ... }) / el.scrollTo({ ... }) / scrollIntoView({ ... }): the options-object form is Safari 14+
          if ((c.property.name === 'scrollTo' || c.property.name === 'scrollBy' || c.property.name === 'scrollIntoView') && node.arguments[0] && node.arguments[0].type === 'ObjectExpression' && !allowed('scrollTo({})')) {
            report(`.${c.property.name}({…})`, node, '메서드');
          }
          // NodeList / HTMLCollection / TouchList .forEach(): not in Safari 9
          if (c.property.name === 'forEach' && !allowed('NodeList.prototype.forEach')) {
            const o = c.object;
            const bad = (o.type === 'CallExpression' && o.callee.type === 'MemberExpression' && o.callee.property.type === 'Identifier' && ARRAYLIKE_CALLS.has(o.callee.property.name)) ||
              (o.type === 'MemberExpression' && !o.computed && o.property.type === 'Identifier' && ARRAYLIKE_PROPS.has(o.property.name));
            if (bad) report('NodeList.forEach()', node, '메서드');
          }
        }
        break;
      }
      case 'MemberExpression': {
        if (!node.computed && node.property.type === 'Identifier') {
          const prop = node.property.name;
          if (node.object.type === 'Identifier') {
            const full = `${node.object.name}.${prop}`;
            if (statics.has(full) && !allowed(full)) report(full, node, '정적 메서드');
            if (GLOBAL_OBJECTS.has(node.object.name) && globals.has(prop) && !allowed(prop)) report(full, node, '전역');
          }
          if (methods.has(prop) && parent && parent.type === 'CallExpression' && parentKey === 'callee' && !allowed(`Array.prototype.${prop}`) && !allowed(`String.prototype.${prop}`)) {
            report(`.${prop}()`, node, '메서드');
          }
        }
        break;
      }
      default:
        break;
    }
    if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') && node.body) node.body.__fnBody = true;
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === '__fnBody') continue;
      const v = node[key];
      if (Array.isArray(v)) for (const c of v) walk(c, node, key);
      else if (v && typeof v === 'object' && typeof v.type === 'string') walk(v, node, key);
    }
  };
  walk(ast, null, null);
  return problems;
}

export function checkCss(css) {
  const problems = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [
    [/display\s*:\s*(inline-)?grid\b/i, 'CSS Grid'],
    [/\bgrid-template/i, 'CSS Grid'],
    [/\bvar\s*\(/i, 'CSS 사용자 정의 속성 var()'],
    [/--[a-z0-9-]+\s*:/i, 'CSS 사용자 정의 속성 선언'],
    [/[\d.]\s*(vh|vw|vmin|vmax)\b/i, '뷰포트 단위(vh/vw)'],
    [/\benv\s*\(/i, 'env()'],
    [/\$[a-z][a-z0-9-]*/i, '풀리지 않은 디자인 토큰'],
  ];
  for (const [re, what] of rules) {
    const m = re.exec(stripped);
    if (m) problems.push(`금지된 CSS: ${what} ("${m[0]}")`);
  }
  return problems;
}

const NAMED_COLORS = 'white|black|red|green|blue|yellow|orange|purple|pink|gray|grey|silver|gold|brown|cyan|magenta|navy|teal|maroon|olive|lime|aqua|fuchsia|ivory|beige|tan|crimson|coral|salmon|tomato';

/**
 * A CSS *source* file must use semantic tokens, never literal colours
 * (docs/DESIGN.md). `transparent` and `currentColor` are fine.
 */
export function checkSourceColors(css, file = '') {
  const problems = [];
  // token names such as $color-neon-yellow are not colour words
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\$[a-z][a-z0-9-]*/gi, '$');
  const re = new RegExp(`#[0-9a-fA-F]{3,8}\\b|\\b(?:rgba?|hsla?)\\s*\\(|:[^;{}]*\\b(?:${NAMED_COLORS})\\b`, 'g');
  let m;
  while ((m = re.exec(stripped))) problems.push(`리터럴 색 "${m[0].trim()}"${file ? ' (' + file + ')' : ''}`);
  return problems;
}

/** Client TS must not set colours inline; use classes. */
export function checkTsColors(src, file = '') {
  const problems = [];
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const rules = [
    [/['"]#[0-9a-fA-F]{3,8}['"]/, '리터럴 색'],
    [/\b(?:rgba?|hsla?)\s*\(/, '리터럴 색 함수'],
    [/\.style\.(?:color|background\w*|border\w*|boxShadow|outline\w*|fill|stroke)\b/, '인라인 색 스타일'],
    [/\.style\.cssText/, 'style.cssText'],
    [/setProperty\(\s*['"](?:color|background|border)/, '인라인 색 스타일'],
  ];
  for (const [r, what] of rules) {
    const m = r.exec(code);
    if (m) problems.push(`${what}: ${m[0]}${file ? ' (' + file + ')' : ''}`);
  }
  return problems;
}

function tsFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFiles(p));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const js = process.argv[2] ?? join(root, 'dist/client/app.js');
  const css = process.argv[3] ?? join(root, 'dist/client/app.css');
  if (!existsSync(js)) {
    console.error(`번들이 없습니다: ${js} — npm run build를 먼저 실행하세요.`);
    process.exit(1);
  }
  const code = readFileSync(js, 'utf8');
  const problems = checkJs(code);
  if (existsSync(css)) problems.push(...checkCss(readFileSync(css, 'utf8')));
  // theme-logic.ts holds the <meta theme-color> hex values (not styling); faces/testkit.ts is the ?facetest dev hook that hides its probe element inline
  const COLOR_SCAN_SKIP = ['src/client/core/theme-logic.ts', 'src/client/surfaces/ambient/faces/testkit.ts'];
  for (const f of tsFiles(join(root, 'src/client')).filter((x) => !COLOR_SCAN_SKIP.includes(x.slice(root.length + 1)))) problems.push(...checkTsColors(readFileSync(f, 'utf8'), f.slice(root.length + 1)));
  const poly = [...polyfillsIn(code)];
  if (problems.length) {
    console.error(`check:es5 실패 (${problems.length}건):`);
    for (const p of problems) console.error('  - ' + p);
    process.exit(1);
  }
  console.log(`check:es5 통과: ${js} (ES5 문법, 금지 API 없음, 포함된 폴리필: ${poly.length ? poly.join(', ') : '없음'})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
