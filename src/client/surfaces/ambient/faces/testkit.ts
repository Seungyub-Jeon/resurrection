/*
 * Dev/test hook (only wired when the page is opened with ?facetest): lets scripts/check-layout.mjs exercise every
 * registered face off-screen with a fake clock: mount at a box, tick 0..61 s, resize, unmount, and report
 * exceptions, root box changes, children outside the root and inline literal colours.
 */
import { FACES } from './index';
import type { ClockTime } from './types';

function timeAt(base: number, sec: number): ClockTime {
  var ms = base + sec * 1000;
  var d = new Date(ms);
  return { h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: 0, epochMs: ms };
}

export function installFaceTestKit(h: (spec: string, attrs?: any, children?: any) => HTMLElement): void {
  var w: any = window;
  w.__rzFaces = {
    ids: function () {
      var out: string[] = [];
      for (var i = 0; i < FACES.length; i++) out.push(FACES[i]().id);
      return out;
    },
    exercise: function (index: number, width: number, height: number, theme: string) {
      var errors: string[] = [];
      var outside: string[] = [];
      var boxChanged = false;
      var literal: string[] = [];
      var face = FACES[index]();
      var root = document.createElement('div');
      root.className = 'amb-facebox';
      var st = root.style;
      st.position = 'fixed';
      st.left = '0px';
      st.top = '0px';
      st.width = width + 'px';
      st.height = height + 'px';
      st.visibility = 'hidden';
      st.zIndex = '-1';
      document.body.appendChild(root);
      var base = Date.UTC(2025, 0, 1, 9, 59, 40);
      var env = { h: h, theme: (theme === 'dark' ? 'dark' : 'light') as 'light' | 'dark', reducedMotion: false };
      function scan(label: string): void {
        var rr = root.getBoundingClientRect();
        var all = root.getElementsByTagName('*');
        for (var i = 0; i < all.length; i++) {
          var r = all[i].getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && (r.left < rr.left - 1 || r.top < rr.top - 1 || r.right > rr.right + 1 || r.bottom > rr.bottom + 1)) {
            if (outside.length < 5) outside.push(label + ' ' + (all[i].className || all[i].tagName));
          }
          var css = (all[i] as HTMLElement).style ? (all[i] as HTMLElement).style.cssText : '';
          if (/#[0-9a-f]{3,8}\b|rgb|hsl/i.test(css) && literal.length < 5) literal.push(String(all[i].className));
        }
      }
      var rect0: any = null;
      try {
        face.mount(root, { w: width, h: height }, timeAt(base, 0), env);
        var r0 = root.getBoundingClientRect();
        rect0 = [r0.left, r0.top, r0.width, r0.height];
        scan('mount');
        for (var i = 1; i <= 61; i++) {
          face.tick(timeAt(base, i), i % 3 !== 0);
          var r = root.getBoundingClientRect();
          if (r.left !== rect0[0] || r.top !== rect0[1] || r.width !== rect0[2] || r.height !== rect0[3]) boxChanged = true;
          if (i % 10 === 0 || i < 3) scan('tick' + i);
        }
        if (face.frame) for (var k = 0; k < 5; k++) face.frame(timeAt(base, 62 + k / 10));
        face.resize({ w: Math.max(40, width - 40), h: Math.max(40, height - 40) }, timeAt(base, 62));
        scan('resize');
      } catch (e) {
        errors.push(String(e));
      }
      try {
        face.unmount();
      } catch (e2) {
        errors.push('unmount ' + String(e2));
      }
      if (root.parentNode) root.parentNode.removeChild(root);
      return { id: face.id, errors: errors, boxChanged: boxChanged, outside: outside, literal: literal };
    },
  };
}
