import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Source-level contract check for the clock-face registry (the faces touch the DOM, so the host test project
// cannot import them; the in-browser contract is exercised by `npm run check:layout` through ?facetest).
const dir = join(dirname(fileURLToPath(import.meta.url)), '../src/client/surfaces/ambient/faces');
const index = readFileSync(join(dir, 'index.ts'), 'utf8');

test('face registry: one import and one factory entry per face, files and css exist, ids and titles unique', () => {
  const imports = [...index.matchAll(/import \{ (create\w+Face) \} from '\.\/(\w+)';/g)].map((m) => ({ fn: m[1], file: m[2] }));
  assert.ok(imports.length >= 1);
  const entries = [...index.matchAll(/^\s+(create\w+Face),$/gm)].map((m) => m[1]);
  assert.deepEqual(entries, imports.map((i) => i.fn), 'every imported factory is registered, in order');
  const ids = new Set();
  const titles = new Set();
  for (const { fn, file } of imports) {
    const src = readFileSync(join(dir, `${file}.ts`), 'utf8');
    assert.ok(src.includes(`export function ${fn}(`), `${file}.ts exports ${fn}`);
    const id = /id: '([a-z][a-z0-9-]*)'/.exec(src)?.[1];
    const title = /title: '([^']+)'/.exec(src)?.[1];
    const desc = /description: '([^']+)'/.exec(src)?.[1];
    assert.ok(id && title && desc, `${file}: id/title/description`);
    assert.ok(desc.length <= 24, `${file}: description <= 24 characters (${desc.length})`);
    assert.ok(/[가-힣]/.test(title) && /[가-힣]/.test(desc), `${file}: Korean title and description`);
    assert.ok(!ids.has(id) && !titles.has(title), `${file}: duplicate id/title`);
    ids.add(id);
    titles.add(title);
    for (const m of ['mount:', 'tick:', 'resize:', 'unmount:']) assert.ok(src.includes(m), `${file}: ${m}`);
    const cssPath = join(dir, `${file}.css`);
    if (existsSync(cssPath)) {
      const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const sel of css.matchAll(/(?:^|\})\s*([^{}@]+)\{/g)) {
        for (const part of sel[1].split(',')) {
          const p = part.trim();
          if (p && !/^(from|to|\d+%)$/.test(p)) assert.ok(p.startsWith(`.cf-${id}-`), `${file}.css: selector "${p}" must start with .cf-${id}-`);
        }
      }
    }
  }
});
