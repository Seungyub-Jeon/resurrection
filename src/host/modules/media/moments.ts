/*
 * "Save this moment": append a Markdown entry (time, caption text around it,
 * title and a link with t=) to <dataDir>/moments.md.
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clock, type Line } from './captions.js';

export const MOMENTS_FILE = 'moments.md';

export interface MomentInput {
  videoId: string | null;
  url: string;
  title: string;
  channel: string;
  pos: number;
  /** Caption lines around the position: previous, current, next (any may be missing). */
  context: { before: Line | null; at: Line | null; after: Line | null };
  note?: string;
  when: Date;
}

export function watchUrl(videoId: string | null, fallback: string, pos: number): string {
  const t = Math.max(0, Math.floor(pos));
  if (videoId && /^[\w-]{6,20}$/.test(videoId)) return `https://www.youtube.com/watch?v=${videoId}&t=${t}s`;
  try {
    const u = new URL(fallback);
    u.searchParams.set('t', `${t}s`);
    u.hash = '';
    return u.toString();
  } catch {
    return fallback;
  }
}

function mdEscape(s: string): string {
  return s.replace(/[\\[\]]/g, '\\$&').replace(/\s+/g, ' ').trim();
}

function stamp(d: Date): string {
  const p = (n: number) => (n < 10 ? '0' + n : String(n));
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatMoment(m: MomentInput): string {
  const label = clock(m.pos);
  const url = watchUrl(m.videoId, m.url, m.pos);
  const head = `- **${label}** · [${mdEscape(m.title || '제목 없음')}](${url})` + (m.channel ? ` · ${mdEscape(m.channel)}` : '') + ` · 저장 ${stamp(m.when)}`;
  const out = [head];
  const q = (l: Line | null, bold: boolean) => {
    if (!l) return;
    const text = l[2].replace(/\s+/g, ' ');
    out.push(`  > ${bold ? `**${text}**` : text}`);
  };
  q(m.context.before, false);
  q(m.context.at, true);
  q(m.context.after, false);
  const note = (m.note ?? '').replace(/\s+/g, ' ').trim();
  if (note) out.push(`  - 메모: ${note.slice(0, 300)}`);
  return out.join('\n') + '\n';
}

/** Append one entry; creates the file with a heading on first use (mode 600). Returns the file path. */
export function appendMoment(dataDir: string, m: MomentInput): string {
  const file = join(dataDir, MOMENTS_FILE);
  if (!existsSync(file)) writeFileSync(file, '# 저장한 순간\n\n', { mode: 0o600 });
  appendFileSync(file, formatMoment(m));
  return file;
}
