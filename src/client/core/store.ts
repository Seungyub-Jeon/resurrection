/*
 * Client slice store. Applies `state` (full replace) and `patch` (one slice)
 * and notifies subscribers with the list of changed slice names.
 *
 * Patches carry the global revision at which their slice last changed.
 * Because the server throttles per slice, patches may arrive out of global
 * order; a patch is applied only if it is newer than what we hold for that slice.
 */
import { hasOwn, keys } from './env';

export type Listener = (changed: string[]) => void;

interface Sub {
  names: string[] | null;
  fn: Listener;
}

export class Store {
  rev = 0;
  private slices: { [name: string]: any } = {};
  private json: { [name: string]: string } = {};
  private sliceRev: { [name: string]: number } = {};
  private subs: Sub[] = [];

  get(name: string): any {
    return hasOwn(this.slices, name) ? this.slices[name] : undefined;
  }

  /** Values for a list of names (missing ones are undefined). */
  pick(names: string[]): { [name: string]: any } {
    var out: { [name: string]: any } = {};
    for (var i = 0; i < names.length; i++) out[names[i]] = this.get(names[i]);
    return out;
  }

  applyState(rev: number, slices: { [name: string]: any }): void {
    var changed: string[] = [];
    var seen: { [name: string]: boolean } = {};
    var names = keys(slices);
    for (var i = 0; i < names.length; i++) {
      var n = names[i];
      seen[n] = true;
      var j = JSON.stringify(slices[n]);
      if (this.json[n] !== j) changed.push(n);
      this.slices[n] = slices[n];
      this.json[n] = j;
      this.sliceRev[n] = rev;
    }
    var old = keys(this.slices);
    for (var k = 0; k < old.length; k++) {
      if (!seen[old[k]]) {
        delete this.slices[old[k]];
        delete this.json[old[k]];
        delete this.sliceRev[old[k]];
        changed.push(old[k]);
      }
    }
    this.rev = rev;
    if (changed.length) this.emit(changed);
  }

  applyPatch(rev: number, name: string, value: any): void {
    if (hasOwn(this.sliceRev, name) && rev <= this.sliceRev[name]) return;
    this.sliceRev[name] = rev;
    if (rev > this.rev) this.rev = rev;
    var j = JSON.stringify(value);
    if (this.json[name] === j) return;
    this.slices[name] = value;
    this.json[name] = j;
    this.emit([name]);
  }

  /** Subscribe to some slices (or all with null). Returns an unsubscribe function. */
  subscribe(names: string[] | null, fn: Listener): () => void {
    var sub: Sub = { names: names, fn: fn };
    this.subs.push(sub);
    var self = this;
    return function () {
      for (var i = 0; i < self.subs.length; i++) {
        if (self.subs[i] === sub) {
          self.subs.splice(i, 1);
          return;
        }
      }
    };
  }

  private emit(changed: string[]): void {
    var subs = this.subs.slice();
    for (var i = 0; i < subs.length; i++) {
      var s = subs[i];
      var hit: string[] = [];
      if (s.names === null) hit = changed;
      else {
        for (var c = 0; c < changed.length; c++) {
          for (var n = 0; n < s.names.length; n++) {
            if (s.names[n] === changed[c]) {
              hit.push(changed[c]);
              break;
            }
          }
        }
      }
      if (!hit.length) continue;
      try {
        s.fn(hit);
      } catch (e) {
        if (window.console) console.error('store listener failed', e);
      }
    }
  }
}
