/*
 * The "what to do on the Mac" panel (Watch when Chrome is not connected; Settings when a status row is tapped).
 * It fills its parent (a pale rounded panel in the Watch remote's look): title, the big compare number (pending),
 * then ONE scroll area with the lead, the numbered steps (dark round marks) and notes, and a small foot line.
 * The words come from ./guide-text; this file only draws them. ES5 only.
 */
import { append, clear, cls, h, show, text } from './dom';
import { runs, type Guide } from './guide-text';

export interface GuideView {
  el: HTMLElement;
  set(g: Guide): void;
}

/** Plain text with `literal` runs: literals get their own bold span (an address or command is easy to find). */
function rich(el: HTMLElement, s: string): void {
  var parts = runs(s);
  for (var i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    if (i % 2 === 1) append(el, h('span.gd-lit', null, parts[i]));
    else append(el, parts[i]);
  }
}

export function buildGuide(): GuideView {
  var title = h('div.rz-2line.gd-title');
  var code = h('div.rz-1line.gd-code');
  var lead = h('div.gd-lead');
  var steps = h('div.gd-steps');
  var notes = h('div.gd-notes');
  var scroll = h('div.rz-scroll.gd-scroll', null, [lead, steps, notes]);
  var foot = h('div.rz-1line.gd-foot');
  var el = h('div.gd', { role: 'status', 'aria-live': 'polite' }, [title, code, scroll, foot]);
  var last = '';
  return {
    el: el,
    set: function (g) {
      if (g.sig === last) return;
      last = g.sig;
      text(title, g.title);
      text(code, g.code);
      show(title, !!g.title);
      show(code, !!g.code);
      text(lead, g.lead);
      show(lead, !!g.lead);
      clear(steps);
      for (var i = 0; i < g.steps.length; i++) {
        var t = h('div.gd-st');
        rich(t, g.steps[i]);
        steps.appendChild(h('div.gd-step', null, [h('div.gd-n', null, String(i + 1)), t]));
      }
      show(steps, g.steps.length > 0);
      clear(notes);
      for (var k = 0; k < g.notes.length; k++) {
        var n = h('div.gd-note');
        rich(n, g.notes[k]);
        notes.appendChild(n);
      }
      show(notes, g.notes.length > 0);
      text(foot, g.foot);
      show(foot, !!g.foot);
      cls(el, 'is-code', !!g.code);
      scroll.scrollTop = 0;
    },
  };
}
