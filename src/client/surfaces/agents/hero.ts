/*
 * Agents surface: the HERO, the selected session (flat state fill) or, when it has permission requests, the
 * request being viewed: tool, full input (code box), expiry. ES5 only.
 */
import { attr, clear, h, show, text } from '../../core/dom';
import { clean, cleanBlock } from '../../core/text';
import { AGENT_UP, ago, clock, keyLabel, noSessionText, primaryLine, statusGlyph, statusWord, termLabel, until, type RequestView, type SessionView } from './model';
import { t1 } from './ui';

export interface HeroEls {
  hero: HTMLElement;
  /** "요청 1/2" step cell (the surface binds its tap) */
  step: HTMLElement;
}

// the hero's parts, set while mounted (heroEl = null otherwise)
var heroEl: HTMLElement | null = null;
var hLabel: HTMLElement, hStepText: HTMLElement, hStep: HTMLElement, hHead: HTMLElement, hState: HTMLElement;
var hPhoto: HTMLElement, hBody: HTMLElement, hCode: HTMLElement, hNote: HTMLElement;
/** The request whose input fills the code box: rebuilt only when the request changes. */
var codeSig = '';

export function buildHero(): HeroEls {
  hLabel = t1('ag-hlabel');
  hStepText = t1('ag-steptext');
  hStep = h('div.ag-step', { role: 'button' }, [hStepText]);
  hHead = t1('ag-hhead');
  hState = t1('ag-hstate');
  hPhoto = t1('ag-hphoto');
  hBody = h('div.ag-hbody.rz-scroll');
  hCode = h('div.ag-hcode.rz-scroll');
  hNote = t1('ag-hnote');
  heroEl = h('div.ag-hero', null, [hStep, h('div.ag-hlabelrow', null, [hLabel]), hHead, hState, hPhoto, hBody, hCode, hNote]);
  codeSig = ''; // a fresh (empty) code box: the next request view must fill it even if it is the same request
  return { hero: heroEl, step: hStep };
}

export function dropHero(): void {
  heroEl = null;
}

function buildCode(box: HTMLElement, fields: Array<{ key: string; text: string }>): void {
  for (var f = 0; f < fields.length; f++) {
    var field = h('div.ag-cfield');
    if (fields[f].key) field.appendChild(h('div.ag-ckey.rz-1line', null, clean(keyLabel(fields[f].key), 40)));
    var block = h('div.ag-cblock');
    var lines = cleanBlock(fields[f].text, 400, 600, 20000).split('\n');
    for (var ln = 0; ln < lines.length; ln++) block.appendChild(h('div.ag-ln', null, lines[ln] === '' ? '\u00A0' : lines[ln]));
    field.appendChild(block);
    box.appendChild(field);
  }
}

/**
 * s = the selected session (null: none), reqs = its requests, viewIdx = 0..n-1 request, n = session view,
 * busy = a decision is being sent, stateCls = the session's state classes (same as its index row).
 */
export function renderHero(s: SessionView | null, reqs: RequestView[], viewIdx: number, busy: boolean, nowMs: number, stateCls: string): void {
  var hero = heroEl;
  if (!hero) return;
  if (!s) {
    hero.className = 'ag-hero';
    text(hLabel, 'AGENTS');
    text(hHead, '작업 창 없음');
    text(hState, '—');
    text(hBody, noSessionText());
    show(hCode, false);
    show(hBody, true);
    show(hStep, false);
    show(hNote, false);
    show(hPhoto, false);
    return;
  }
  var req = viewIdx >= 0 && viewIdx < reqs.length ? reqs[viewIdx] : null;
  var up = AGENT_UP[s.agent] || String(s.agent).toUpperCase();
  show(hStep, reqs.length > 0);
  var stepCls = reqs.length > 0 ? ' has-step' : '';
  if (reqs.length) {
    text(hStepText, viewIdx < reqs.length ? '요청 ' + (viewIdx + 1) + '/' + reqs.length : '작업 창 보기');
    attr(hStep, 'aria-label', viewIdx < reqs.length ? '권한 요청 ' + (viewIdx + 1) + ' / ' + reqs.length + '. 누르면 다음으로' : '작업 창 정보. 누르면 첫 요청으로');
  }
  if (req) {
    hero.className = 'ag-hero is-request ' + (req.actionable ? 'is-wait-permission' : 'is-wait-input') + stepCls;
    text(hLabel, up + ' · ' + clean(req.project || s.project, 40) + ' · 권한 요청');
    text(hHead, clean(req.tool, 80));
    var exp = req.actionable && req.expiresAt ? ' · ' + until(req.expiresAt - nowMs) + ' 터미널로 넘어감' : '';
    text(hState, '요청 ' + ago(nowMs - req.createdAt) + ' 전' + (req.subagent ? ' · 서브에이전트' + (req.agentType ? ' (' + clean(req.agentType, 24) + ')' : '') : '') + exp);
    // code box: one block per real line with a hanging indent; rebuilt only when the request changes, opens at the top
    var fields = req.fields && req.fields.length ? req.fields : [{ key: '', text: '(입력 없음)' }];
    var sig = req.id + '|' + JSON.stringify(fields).length;
    if (sig !== codeSig) {
      codeSig = sig;
      clear(hCode);
      buildCode(hCode, fields);
      hCode.scrollTop = 0;
    }
    show(hCode, true);
    show(hBody, false);
    // a request that cannot be answered here is explained in the control band, not twice
    var note = req.actionable ? (busy ? '보내는 중…' : req.truncated ? '입력이 길어 앞부분만 보입니다. 전체는 터미널에서 확인하세요.' : '') : '';
    text(hNote, note ? clean(note, 160) : '\u00A0');
    show(hNote, true);
    show(hPhoto, false);
    return;
  }
  codeSig = '';
  // session view
  hero.className = 'ag-hero ' + stateCls + stepCls;
  text(hLabel, up + (s.terminal ? ' · ' + clean(termLabel(s.terminal), 60) : ' · 터미널 모름'));
  text(hHead, clean(s.project, 80));
  text(hState, statusGlyph(s) + ' ' + statusWord(s) + ' · ' + ago(nowMs - s.statusSince) + ' 전부터' + (s.subagents > 0 ? ' · 서브에이전트 ' + s.subagents : ''));
  var lines2: string[] = [];
  if (s.cwd) lines2.push(s.cwd);
  if (s.limited) lines2.push('아직 활동이 없어 간단히만 보입니다. 이 작업 창이 활동하면 자세히 보입니다. (코딩 에이전트 연결 전이면, 연결한 뒤 새로 연 작업 창부터 자세히 보입니다.)');
  if (s.prompt) lines2.push('마지막 요청: “' + s.prompt + '”');
  var pl = primaryLine(s);
  if (pl) lines2.push(pl);
  if (s.contextPct !== null && s.contextPct !== undefined) lines2.push('컨텍스트 ' + s.contextPct + '%');
  text(hBody, cleanBlock(lines2.join('\n'), 40, 400, 3000));
  var nPhotos = typeof s.photos === 'number' ? s.photos : 0;
  if (nPhotos > 0) text(hPhoto, '보낸 사진 ' + nPhotos + '장' + (s.lastPhotoAt ? ' · ' + clock(s.lastPhotoAt) : ''));
  show(hPhoto, nPhotos > 0);
  show(hCode, false);
  show(hBody, true);
  show(hNote, false);
}
