#!/usr/bin/env node
/*
 * Screenshot one clock face (needs a built tree and Google Chrome).
 *
 *   node scripts/shoot-face.mjs --face flip [--at 10:42:55] [--advance 2] [--delay 120] [--burst 4 --every 60]
 *                               [--theme light|dark] [--size 1024x768] [--name flip-demo]
 *
 * The page is opened with ?face=<id>&at=<HH:MM:SS> (the face shows that host time at load, then runs on in real
 * time). --advance waits that many seconds after load (so --at 10:42:58 --advance 2 lands on the minute change),
 * --delay waits that many extra ms (catches a transition part-way), --burst takes N shots --every ms apart.
 * Files go to the theme-shots folder of the current session: <name>[-i].png.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, openTablet, setQuery, sleep, startFixtureServer } from './ui-fixtures.mjs';

const arg = (k, d) => {
  const i = process.argv.indexOf('--' + k);
  return i >= 0 ? process.argv[i + 1] : d;
};
const face = arg('face', 'flip');
const at = arg('at', '');
const advance = Number(arg('advance', '0'));
const delay = Number(arg('delay', '0'));
const burst = Number(arg('burst', '1'));
const every = Number(arg('every', '60'));
const theme = arg('theme', 'light');
const [w, h] = arg('size', '1024x768').split('x').map(Number);
const name = arg('name', `face-${face}-${theme}-${w}x${h}`);
const out = process.env.SHOT_DIR || new URL('../dist/shots/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

setQuery(`?face=${encodeURIComponent(face)}${at ? '&at=' + at : ''}`);
const fx = await startFixtureServer();
const chrome = await launchChrome();
try {
  await chrome.viewport(w, h);
  await openTablet(chrome, fx, theme);
  fx.server.director.pin('ambient');
  await sleep(900 + advance * 1000 + delay);
  for (let i = 0; i < burst; i++) {
    const file = join(out, burst > 1 ? `${name}-${i}.png` : `${name}.png`);
    await chrome.shot(file);
    console.log(file);
    if (i + 1 < burst) await sleep(every);
  }
} finally {
  chrome.close();
  await fx.close();
}
process.exit(0);
