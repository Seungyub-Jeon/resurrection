import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCss, checkJs } from '../scripts/check-es5.mjs';
import { prefixCss, resolveTokens } from '../scripts/build.mjs';

test('check-es5 rejects ES2015+ syntax', () => {
  for (const src of ['let a = 1;', 'var f = () => 1;', 'var s = `x`;', 'class A {}', 'var {a} = o;', 'for (var x of y) {}', 'async function f() {}']) {
    assert.ok(checkJs(src).length > 0, src);
  }
  assert.deepEqual(checkJs('var a = [1].map(function (x) { return x * 2; }); a.indexOf(2);'), []);
});

test('check-es5 rejects forbidden globals and methods', () => {
  const p = checkJs('new Promise(function(){}); fetch("/"); new Map(); new Set(); Symbol("x"); Object.assign({}, {}); Array.from([]); [1].find(f); [1].includes(1); "a".startsWith("a"); "a".padStart(2); requestIdleCallback(f); window.Promise;');
  for (const name of ['Promise', 'fetch', 'Map', 'Set', 'Symbol', 'Object.assign', 'Array.from', '.find()', '.includes()', '.startsWith()', '.padStart()', 'requestIdleCallback', 'window.Promise']) {
    assert.ok(p.some((x) => x.includes(name)), `expected ${name} to be flagged: ${p.join(' | ')}`);
  }
  // Property names that merely look like globals are fine.
  assert.deepEqual(checkJs('var o = { Map: 1, find: 2 }; o.Map; o.find; requestAnimationFrame(function(){});'), []);
});

test('check-es5 rejects DOM/JS APIs missing in Safari 9-12', () => {
  const src = [
    'document.body.remove();', 'document.body.append(a);', 'document.body.prepend(a);', 'a.closest("x");', 'a.replaceWith(b);',
    'document.querySelectorAll("a").forEach(f);', 'a.childNodes.forEach(f);', 'e.touches.forEach(f);',
    'Array.from(x);', 'Object.assign({}, {});', '[1].includes(1);', '"a".padStart(2);', '[1].find(f);', '[1].findIndex(f);',
    'Number.isFinite(1);', 'Math.sign(1);', 'Math.trunc(1.5);', 'new Event("x");', 'new CustomEvent("x");', 'window.scrollTo({ top: 0 });',
  ];
  for (const one of src) assert.ok(checkJs(one).length > 0, one);
  // the ES5 spellings are fine
  assert.deepEqual(checkJs('window.scrollTo(0, 0); var l = document.querySelectorAll("a"); for (var i = 0; i < l.length; i++) l[i].x; [1].forEach(f); [].slice.call(l).forEach(f); var e = document.createEvent("Event"); isFinite(1);'), []);
});

test('check-es5 accepts a forbidden API only when its polyfill is bundled; Proxy never', () => {
  assert.deepEqual(checkJs('/*! rz-polyfill: Object.assign */ Object.assign({}, {});'), []);
  assert.ok(checkJs('/*! rz-polyfill: Proxy */ new Proxy({}, {});').length === 1);
});

test('check-es5 rejects block-level function declarations', () => {
  assert.equal(checkJs('if (a) { function f() {} }').length, 1);
  assert.deepEqual(checkJs('function g() { function f() {} }'), []);
});

test('CSS checks and build-time token/prefix handling', () => {
  assert.ok(checkCss('.a{display:grid}').length);
  assert.ok(checkCss('.a{color:var(--x)}').length);
  assert.ok(checkCss('.a{height:100vh}').length);
  assert.ok(checkCss('.a{padding:env(safe-area-inset-top)}').length);
  assert.ok(checkCss('.a{color:$color-bg}').length);
  assert.deepEqual(checkCss('.a{display:flex;color:#fff}'), []);
  assert.equal(resolveTokens('a{color:$c}', { c: '#000' }, 'x'), 'a{color:#000}');
  assert.throws(() => resolveTokens('a{color:$nope}', {}, 'x'));
  assert.equal(prefixCss('.a{display:flex;transform:scale(2)}'), '.a{display:-webkit-flex;display:flex;-webkit-transform:scale(2);transform:scale(2)}');
});
