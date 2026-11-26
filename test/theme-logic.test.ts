import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDaytime, minutesOfDay, modeLabel, nextMode, resolveTheme } from '../src/client/core/theme-logic.js';
import { indexPage, manifestJson, notPairedPage } from '../src/host/core/pages.js';
import { http, startServer } from './helpers.js';

test('theme mode cycles auto -> light -> dark -> auto with the rail labels', () => {
  assert.equal(nextMode('auto'), 'light');
  assert.equal(nextMode('light'), 'dark');
  assert.equal(nextMode('dark'), 'auto');
  assert.deepEqual(modeLabel('auto'), { glyph: '◐', label: '자동' });
  assert.equal(modeLabel('light').label, '밝게');
  assert.equal(modeLabel('dark').label, '어둡게');
});

test('auto: browser preference wins when real, otherwise the Mac clock (light 07:00-19:00)', () => {
  assert.equal(resolveTheme('auto', 'dark', true), 'dark');
  assert.equal(resolveTheme('auto', 'light', false), 'light');
  assert.equal(resolveTheme('auto', null, true), 'light');
  assert.equal(resolveTheme('auto', null, false), 'dark');
  assert.equal(resolveTheme('light', 'dark', false), 'light');
  assert.equal(resolveTheme('dark', 'light', true), 'dark');
  // Mac in UTC+9: 2025-01-01T22:00Z is 07:00 there, 09:59Z is 18:59
  const at = (iso: string) => Date.parse(iso);
  assert.equal(minutesOfDay(at('2025-01-01T22:00:00Z'), 540), 7 * 60);
  assert.equal(isDaytime(at('2025-01-01T21:59:00Z'), 540), false);
  assert.equal(isDaytime(at('2025-01-01T22:00:00Z'), 540), true);
  assert.equal(isDaytime(at('2025-01-02T09:59:00Z'), 540), true);
  assert.equal(isDaytime(at('2025-01-02T10:00:00Z'), 540), false);
});

test('index page: pre-paint theme script, weight, manifest and home-screen meta', () => {
  const html = indexPage('abc', 60, 27500);
  assert.match(html, /data-weight="27500"/);
  assert.match(html, /<script>\(function\(\)\{try\{var d=document\.documentElement/);
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
  assert.match(html, /name="apple-mobile-web-app-title"/);
  assert.match(html, /name="theme-color"/);
  assert.ok(html.indexOf('rel="stylesheet"') < html.indexOf('rz-light'), 'script runs after the stylesheet link');
  assert.match(notPairedPage(), /홈 화면에 추가한 앱/);
});

test('manifest and icons are public (no cookie), manifest is valid JSON', async () => {
  const t = await startServer();
  try {
    const r = await http(t.port, 'GET', '/manifest.webmanifest');
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /manifest\+json/);
    const m = JSON.parse(r.body);
    assert.equal(m.display, 'standalone');
    assert.equal(m.start_url, '/');
    assert.equal(m.icons.length, 2);
    assert.equal(JSON.parse(manifestJson()).short_name, 'Resurrection');
    // fake assets have no icons: still answers without auth
    assert.ok([200, 204].includes((await http(t.port, 'GET', '/apple-touch-icon.png')).status));
  } finally {
    await t.close();
  }
});
