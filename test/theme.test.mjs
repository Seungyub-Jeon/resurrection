import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSourceColors, checkTsColors } from '../scripts/check-es5.mjs';
import { checkThemes, lightOverrides, prefixCss } from '../scripts/build.mjs';
import { contrast, evaluate, loadThemes } from '../scripts/contrast.mjs';

const core = join(dirname(fileURLToPath(import.meta.url)), '../src/client/core');
const themes = loadThemes();

test('both palettes meet the contrast floors (body 7:1, dim 4.5:1, faint 3:1, black on state fills 7:1)', () => {
  for (const [name, theme] of Object.entries(themes)) {
    for (const r of evaluate(theme)) {
      assert.ok(r.ok, `${name}: ${r.fg} on ${r.bg} = ${r.ratio.toFixed(2)} < ${r.min}`);
    }
  }
  assert.ok(contrast('#000000', '#ffffff') > 20.9);
});

test('palettes have identical key sets, colour keys only, every value different between themes', () => {
  const base = JSON.parse(readFileSync(join(core, 'tokens.json'), 'utf8'));
  checkThemes(themes.dark, themes.light, base);
  assert.throws(() => checkThemes({ 'color-a': '#000000' }, { 'color-a': '#000000', 'color-b': '#ffffff' }), /키가 다릅니다/);
  assert.throws(() => checkThemes({ 'color-a': '#000000' }, { 'color-a': '#000000' }), /값이 같습니다/);
  assert.throws(() => checkThemes({ radius: '1' }, { radius: '2' }), /color-/);
});

test('light overrides: only colour declarations, scoped under html.rz-light, shorthands reduced to colour longhands', () => {
  const dark = { 'color-bg': '#000000', 'color-ink': '#ffffff', rule: '3px' };
  const light = { 'color-bg': '#ffffff', 'color-ink': '#000000', rule: '3px' };
  const src = '.a { width: 10px; background: $color-bg; border: $rule solid $color-ink; color: $color-ink; }\nhtml, body { color: $color-ink; }\n@media (max-width: 800px) { .b { background: $color-bg; margin: 0; } }';
  const out = lightOverrides(src, dark, light).replace(/: /g, ':');
  assert.match(out, /html\.rz-light \.a\{background-color:#ffffff;border-color:#000000;color:#000000\}/);
  assert.ok(!out.includes('width:10px'));
  assert.match(out, /html\.rz-light,html\.rz-light body\{color:#000000\}/);
  assert.match(out, /@media \(max-width:800px\)\{html\.rz-light \.b\{background-color:#ffffff\}\n\}/);
  assert.match(prefixCss('.a{display:flex;transition:transform 1s}'), /-webkit-transition/);
});

test('CSS sources and client TS may not contain literal colours', () => {
  assert.deepEqual(checkSourceColors('.a{color:$color-ink;background:transparent;border:3px solid currentColor}'), []);
  for (const bad of ['.a{color:#fff}', '.a{color:#12345678}', '.a{background:rgba(0,0,0,.5)}', '.a{border:1px solid red}', '.a{color:hsl(0,0%,0%)}']) {
    assert.ok(checkSourceColors(bad).length > 0, bad);
  }
  assert.deepEqual(checkTsColors("el.style.width = '10px'; el.style.left = x + '%';"), []);
  for (const bad of ["el.style.color = 'x'", "var c = '#fff';", "el.style.background = a", "var c = 'rgb(0,0,0)'"]) {
    assert.ok(checkTsColors(bad).length > 0, bad);
  }
});

test('browser-chrome colours in pages.ts and theme-logic.ts equal color-bg of each palette', () => {
  const pages = readFileSync(join(core, '../../host/core/pages.ts'), 'utf8');
  const logic = readFileSync(join(core, 'theme-logic.ts'), 'utf8');
  assert.ok(pages.includes(`THEME_COLOR_DARK = '${themes.dark['color-bg']}'`));
  assert.ok(pages.includes(`THEME_COLOR_LIGHT = '${themes.light['color-bg']}'`));
  assert.ok(logic.includes(`dark: '${themes.dark['color-bg']}'`));
  assert.ok(logic.includes(`light: '${themes.light['color-bg']}'`));
});
