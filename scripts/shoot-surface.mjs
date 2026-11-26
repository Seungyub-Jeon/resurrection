#!/usr/bin/env node
/*
 * Screenshot one surface with fixture data (needs a built tree and Google Chrome).
 *
 *   ASSETS_DIR=dist/preview SHOT_DIR=<dir> node scripts/shoot-surface.mjs --surface watch
 *                           [--theme light|dark] [--size 1024x768] [--name x] [--adv] [--playing]
 *                           [--no-video] [--ext none|stale|pending|connected[,code[,staleVersion]]] [--tap '.selector']
 *
 *   --no-video  do not attach the fake Chrome extension (the Watch screen then shows the "not connected" guide)
 *   --ext       overlay `ext` on every media slice the tablet receives, as the host will send it once it knows the
 *               extension's state: e.g. --ext pending,4821  or  --ext stale,,0.1.0   (needs no host support)
 *   --scenario  normal | adversarial | zero fixture data (zero = no sessions, no usage)
 *   --linkdown  show how the surface looks while the link to the Mac is down (stale bar + dimmed controls; preview only)
 *   --tap       tap the first visible element matching the selector after the surface is shown (e.g. '.rz-set', then
 *               in a second run the status row), repeatable by separating selectors with ';'
 *
 * ASSETS_DIR points at a preview client (node scripts/build.mjs --client --out dist/preview), so work in
 * progress can be looked at without being served to the real tablet.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { attachFakeVideo, launchChrome, openTablet, sleep, startFixtureServer } from './ui-fixtures.mjs';

const arg = (k, d) => {
  const i = process.argv.indexOf('--' + k);
  return i >= 0 ? process.argv[i + 1] : d;
};
const surface = arg('surface', 'watch');
const theme = arg('theme', 'light');
const sizes = arg('size', '1024x768').split(',').map((s) => s.split('x').map(Number));
const noVideo = process.argv.includes('--no-video');
const extArg = arg('ext', '');
const tapSel = arg('tap', '');
const scenario = arg('scenario', '');
const out = process.env.SHOT_DIR;
if (!out) {
  console.error('SHOT_DIR is required');
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const fx = await startFixtureServer();
const chrome = await launchChrome();
try {
  const video = noVideo ? { close() {} } : await attachFakeVideo(fx);
  if (!noVideo) video.load(process.argv.includes('--adv'));
  if (extArg) {
    const [state, pendingCode, staleVersion] = extArg.split(',');
    const ext = { state, wantVersion: '0.2.0', port: fx.port };
    if (pendingCode) ext.pendingCode = pendingCode;
    if (staleVersion) ext.staleVersion = staleVersion;
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(function(){var E=${JSON.stringify(ext)};var P=JSON.parse;JSON.parse=function(){var v=P.apply(this,arguments);try{if(v&&v.t==='state'&&v.slices&&v.slices.media)v.slices.media.ext=E;else if(v&&v.t==='patch'&&v.slice==='media'&&v.value)v.value.ext=E;}catch(e){}return v;};})();`,
    });
  }
  for (const [w, h] of sizes) {
    await chrome.viewport(w, h);
    await openTablet(chrome, fx, theme);
    fx.server.director.pin(surface);
    if (scenario) fx.handle.apply(scenario);
    await sleep(1200);
    for (const sel of tapSel.split(';').filter(Boolean)) await chrome.tapSel(sel);
    if (process.argv.includes('--linkdown')) await chrome.eval("(function(){var r=document.querySelector('.rz-root');r.className+=' rz-linkdown';var b=document.querySelector('.rz-stale');b.style.display='';document.querySelector('.rz-main').className+=' is-stale';})()");
    await sleep(300);
    const file = join(out, `${arg('name', surface)}-${theme}-${w}x${h}.png`);
    await chrome.shot(file);
    console.log(file);
  }
  video.close();
} finally {
  chrome.close();
  await fx.close();
}
process.exit(0);
