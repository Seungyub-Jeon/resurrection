#!/usr/bin/env node
/*
 * WCAG 2.x contrast for the colour pairs the UI relies on (docs/DESIGN.md).
 * Both palettes must meet the same floors:
 *   body text  >= 7:1   (text, text-strong on every surface it sits on)
 *   dim text   >= 4.5:1
 *   faint text >= 3:1
 *   state fills carry black (on-fill) text at >= 7:1; rules (ink) >= 7:1 on the ground
 *
 *   node scripts/contrast.mjs        prints the table, exits 1 on a failure
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const core = join(dirname(fileURLToPath(import.meta.url)), '../src/client/core');

export function loadThemes() {
  const read = (n) => JSON.parse(readFileSync(join(core, n), 'utf8'));
  return { dark: read('theme-dark.json'), light: read('theme-light.json') };
}

function channel(v) {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function luminance(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`#rrggbb 형식이 아닌 색: ${hex}`);
  const n = parseInt(m[1], 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const GROUNDS = ['color-bg', 'color-surface'];
const FILLS = ['color-accent', 'color-warn', 'color-urgent', 'color-ok', 'color-alt'];

/** [foreground token, background token, minimum ratio, what it is] */
export function pairs() {
  const out = [];
  for (const bg of GROUNDS) {
    out.push(['color-ink', bg, 7, '제목 · 선(rule)']);
    out.push(['color-text', bg, 7, '본문']);
    out.push(['color-text-dim', bg, 4.5, '흐린 글자']);
    out.push(['color-text-faint', bg, 3, '희미한 글자']);
    out.push(['color-focus', bg, 3, '포커스 윤곽']);
  }
  out.push(['color-on-ink', 'color-ink', 7, '반전(눌림·선택) 글자']);
  // the Ambient flip clock: off-white cards, black numerals (magenta seconds), card visible against the ground
  for (const card of ['color-flip-lo', 'color-flip-hi']) {
    out.push(['color-flip-num', card, 7, '시계 숫자']);
    out.push(['color-flip-sec', card, 4.5, '시계 초 숫자']);
  }
  out.push(['color-flip-rule', 'color-bg', 1.4, '시계 카드 테두리 대 바탕']);
  // the Watch remote: display text, key captions, legends printed on the body, the dial against the body
  out.push(['color-rams-disp-ink', 'color-rams-display', 7, '리모콘 표시창 글자']);
  out.push(['color-rams-on-key', 'color-rams-key', 7, '리모콘 어두운 키 글자']);
  out.push(['color-ink', 'color-rams-dial', 7, '리모콘 밝은 키 · 다이얼 글자']);
  out.push(['color-rams-legend', 'color-rams-body', 4.5, '리모콘 범례 글자']);
  out.push(['color-rams-legend', 'color-rams-dial', 4.5, '리모콘 비활성 키 글자']);
  out.push(['color-on-fill', 'color-rams-orange', 7, '리모콘 선택된 키 글자']);
  out.push(['color-rams-key', 'color-rams-body', 3, '리모콘 키 대 본체']);
  // the Watch index on the same body: transcript panel (dial colour), current line on the display tint, pressed row on the body colour
  out.push(['color-text', 'color-rams-dial', 7, 'Watch 패널 본문 · 안내']);
  out.push(['color-text-dim', 'color-rams-dial', 4.5, 'Watch 패널 자막 줄(현재 아님)']);
  out.push(['color-text-faint', 'color-rams-dial', 3, 'Watch 패널 비활성 줄(광고 중)']);
  out.push(['color-ink', 'color-rams-display', 7, 'Watch 현재 줄 글자']);
  out.push(['color-text-dim', 'color-rams-display', 4.5, 'Watch 현재 줄 글자(광고 중)']);
  out.push(['color-ink', 'color-rams-body', 7, 'Watch 눌린 줄 글자']);
  // State is a flat fill with black text: every fill must carry it at body strength.
  for (const f of FILLS) out.push(['color-on-fill', f, 7, '상태 채움 위 글자']);
  return out;
}

export function evaluate(theme) {
  return pairs().map(([fg, bg, min, what]) => {
    const ratio = contrast(theme[fg], theme[bg]);
    return { fg, bg, min, what, ratio, ok: ratio >= min };
  });
}

function main() {
  const themes = loadThemes();
  let bad = 0;
  for (const name of Object.keys(themes)) {
    console.log(`\n[${name}]`);
    for (const r of evaluate(themes[name])) {
      if (!r.ok) bad++;
      console.log(`${r.ok ? ' ok ' : 'FAIL'} ${r.ratio.toFixed(2).padStart(5)}:1 (>=${r.min}) ${r.fg} on ${r.bg}  ${r.what}`);
    }
  }
  if (bad) {
    console.error(`\n대비 기준 미달 ${bad}건`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
