/*
 * Face `flip`: three identical off-white cards HH | MM | SS with block digital numerals drawn from rectangles
 * (lattice digits), a seam and hinge pins through the middle row, 오전/오후 inside the hour card, and a scaleY
 * fold (CSS animation, transform only, no 3D) on the card whose value changed. All geometry is whole pixels
 * from the cell box and the card's own box; nothing is read back from the DOM.
 */
import { flipLayout, type Card } from './flip-model';
import { pairBox, pairRects } from './segments-model';
import type { ClockFace, ClockFaceBox, ClockFaceEnv, ClockTime } from './types';
import { div } from '../../../core/dom';
import { pad2 } from '../../../core/text';

var BORDER = 3; // the card's CSS border width, subtracted to get the inner box without reading the DOM

interface Slot {
  card: HTMLElement;
  halves: HTMLElement[]; // 0 upper (NEW top), 1 lower (OLD bottom), 2 leaf top (OLD top), 3 leaf bottom (NEW bottom)
  seam: HTMLElement;
  inner: HTMLElement;
  pinL: HTMLElement;
  pinR: HTMLElement;
  shown: string;
  innerW: number;
  innerH: number;
  half: number;
  running: boolean;
  token: number; // bumped by every flip/snap: a stale animationend is ignored
}

export function createFlipFace(): ClockFace {
  var root: HTMLElement | null = null;
  var group: HTMLElement | null = null;
  var slots: Slot[] = [];
  var ampm: HTMLElement | null = null;
  var reduced = false;
  var listeners: Array<() => void> = [];

  function build(): void {
    group = div('cf-flip-group', root as HTMLElement);
    for (var i = 0; i < 3; i++) {
      var card = div('cf-flip-card' + (i === 2 ? ' is-sec' : ''), group);
      var clip = div('cf-flip-clip', card);
      var kinds = ['cf-flip-top', 'cf-flip-bot', 'cf-flip-leaf cf-flip-leaf-top', 'cf-flip-leaf cf-flip-leaf-bot'];
      var halves: HTMLElement[] = [];
      for (var k = 0; k < 4; k++) halves.push(div('cf-flip-half ' + kinds[k], clip));
      if (i === 0) ampm = div('cf-flip-ampm rz-1line', clip);
      var seam = div('cf-flip-seam', clip);
      var inner = div('cf-flip-inner', clip);
      var pl = div('cf-flip-pin is-l', clip);
      var pr = div('cf-flip-pin is-r', clip);
      var slot: Slot = { card: card, halves: halves, seam: seam, inner: inner, pinL: pl, pinR: pr, shown: '', innerW: 0, innerH: 0, half: 0, running: false, token: 0 };
      slots.push(slot);
      (function (s: Slot) {
        // the bottom leaf finishing its rise ends the flip: the lower half now shows the new value
        var done = function (ev: any) {
          if (!s.running || (ev && ev.target !== s.halves[3])) return;
          // only the animation of THIS flip may finish it (events from a snapped or superseded flip are stale)
          if (s.halves[3].getAttribute('data-token') !== String(s.token)) return;
          finish(s);
        };
        halves[3].addEventListener('animationend', done, false);
        halves[3].addEventListener('webkitAnimationEnd', done, false);
        listeners.push(function () {
          s.halves[3].removeEventListener('animationend', done, false);
          s.halves[3].removeEventListener('webkitAnimationEnd', done, false);
        });
      })(slot);
    }
  }

  function drawPair(s: Slot, k: number, value: string): void {
    var h = s.halves[k];
    var lower = k === 1 || k === 3;
    var box = pairBox(s.innerW, s.innerH);
    var p = pairRects(box.H, value);
    while (h.firstChild) h.removeChild(h.firstChild);
    var g = document.createElement('div');
    g.className = 'cf-flip-pair';
    g.style.left = box.left + 'px';
    g.style.top = box.top - (lower ? s.half : 0) + 'px';
    g.style.width = box.pairW + 'px';
    g.style.height = box.H + 'px';
    for (var i = 0; i < p.rects.length; i++) {
      var r = document.createElement('div');
      r.className = 'cf-flip-px';
      r.style.left = p.rects[i].l + 'px';
      r.style.top = p.rects[i].t + 'px';
      r.style.width = p.rects[i].w + 'px';
      r.style.height = p.rects[i].h + 'px';
      g.appendChild(r);
    }
    h.appendChild(g);
  }

  function place(s: Slot, c: Card, first: boolean, w: number): void {
    var st = s.card.style;
    st.left = c.x + 'px';
    st.top = c.y + 'px';
    st.width = c.w + 'px';
    st.height = c.h + 'px';
    st.borderRadius = Math.round(c.w * 0.06) + 'px';
    s.innerW = c.w - 2 * BORDER;
    s.innerH = c.h - 2 * BORDER;
    s.half = Math.floor(s.innerH / 2);
    var clip = s.halves[0].parentNode as HTMLElement;
    clip.style.left = '0px';
    clip.style.top = '0px';
    clip.style.width = s.innerW + 'px';
    clip.style.height = s.innerH + 'px';
    for (var k = 0; k < 4; k++) {
      var hs = s.halves[k].style;
      var lower = k === 1 || k === 3;
      hs.left = '0px';
      hs.width = s.innerW + 'px';
      hs.height = (lower ? s.innerH - s.half : s.half) + 'px';
      hs.top = (lower ? s.half : 0) + 'px';
    }
    s.seam.style.left = '0px';
    s.seam.style.width = s.innerW + 'px';
    s.seam.style.top = s.half - 1 + 'px';
    s.inner.style.left = '0px';
    s.inner.style.width = s.innerW + 'px';
    s.inner.style.top = s.half + 1 + 'px';
    var pw = Math.max(3, Math.round(c.w * 0.018));
    var ph = Math.max(6, Math.round(c.w * 0.042));
    var pins = [s.pinL, s.pinR];
    for (var q = 0; q < 2; q++) {
      pins[q].style.width = pw + 'px';
      pins[q].style.height = ph + 'px';
      pins[q].style.top = s.half - Math.round(ph / 2) + 'px';
      pins[q].style.left = (q === 0 ? 0 : s.innerW - pw) + 'px';
    }
    if (first && ampm) {
      var fs = Math.max(11, Math.round(c.w * 0.065));
      var inset = Math.round(c.w * 0.06);
      ampm.style.fontSize = fs + 'px';
      ampm.style.left = inset + 'px';
      ampm.style.top = s.innerH - inset - Math.round(fs * 1.3) + 'px';
      // the label lives in the bottom margin under the numerals; when the card is too small for it, it is left out
      var pb = pairBox(s.innerW, s.innerH);
      var room = s.innerH - (pb.top + pb.H);
      ampm.style.display = room >= Math.round(fs * 1.3) + inset + 2 ? '' : 'none';
    }
    void w;
  }

  function layout(box: ClockFaceBox): void {
    var l = flipLayout(box.w, box.h);
    var gs = (group as HTMLElement).style;
    gs.left = Math.max(0, Math.floor((box.w - l.width) / 2)) + 'px';
    gs.top = Math.max(0, Math.floor((box.h - l.height) / 2)) + 'px';
    gs.width = l.width + 'px';
    gs.height = l.height + 'px';
    for (var i = 0; i < 3; i++) {
      slots[i].token++;
      slots[i].running = false;
      slots[i].shown = '';
      place(slots[i], l.cards[i], i === 0, box.w);
    }
  }

  function setStatic(s: Slot, v: string): void {
    for (var k = 0; k < 4; k++) drawPair(s, k, v);
    for (var j = 2; j < 4; j++) {
      s.halves[j].style.display = 'none';
      s.halves[j].className = s.halves[j].className.replace(/ is-run2?/, '');
    }
  }

  function finish(s: Slot): void {
    s.token++;
    s.running = false;
    setStatic(s, s.shown);
  }

  function flipTo(s: Slot, nv: string, ov: string): void {
    if (s.running) {
      s.token++; // invalidates the running flip's animationend
      setStatic(s, ov); // snap to where the running flip was heading, then start the new one
    }
    s.running = true;
    s.halves[3].setAttribute('data-token', String(s.token));
    drawPair(s, 0, nv); // upper static: NEW top (revealed as the old leaf falls)
    drawPair(s, 1, ov); // lower static: OLD bottom
    drawPair(s, 2, ov); // falling leaf: OLD top
    drawPair(s, 3, nv); // rising leaf: NEW bottom
    // alternate between two identical animations so a flip that follows a snapped one restarts (same class
    // string in the same task would let the old animation run on without a forced reflow)
    var run = s.token % 2 === 0 ? 'is-run' : 'is-run2';
    s.halves[2].className = 'cf-flip-half cf-flip-leaf cf-flip-leaf-top ' + run;
    s.halves[3].className = 'cf-flip-half cf-flip-leaf cf-flip-leaf-bot ' + run;
    s.halves[2].style.display = 'block';
    s.halves[3].style.display = 'block';
  }

  function show(t: ClockTime, animate: boolean): void {
    var h12 = t.h % 12 === 0 ? 12 : t.h % 12;
    var vals = [pad2(h12), pad2(t.m), pad2(t.s)];
    for (var i = 0; i < 3; i++) {
      var s = slots[i];
      if (s.shown === vals[i]) continue;
      var old = s.shown;
      s.shown = vals[i];
      if (animate && !reduced && old !== '') flipTo(s, vals[i], old);
      else setStatic(s, vals[i]);
    }
    if (ampm) {
      var label = t.h < 12 ? '오전' : '오후';
      if (ampm.textContent !== label) ampm.textContent = label;
    }
  }

  return {
    id: 'flip',
    title: '플립',
    description: '넘어가는 카드 시계',
    mount: function (r: HTMLElement, box: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void {
      root = r;
      reduced = env.reducedMotion;
      slots = [];
      ampm = null;
      build();
      layout(box);
      show(t, false);
    },
    tick: function (t: ClockTime, animate: boolean): void {
      show(t, animate);
    },
    resize: function (box: ClockFaceBox, t: ClockTime): void {
      layout(box);
      show(t, false);
    },
    unmount: function (): void {
      for (var i = 0; i < listeners.length; i++) listeners[i]();
      listeners = [];
      slots = [];
      ampm = null;
      group = null;
      root = null;
    },
  };
}
