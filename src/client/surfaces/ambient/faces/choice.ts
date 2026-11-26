/*
 * Which clock face is shown on this tablet: `?face=<id>` (testing) > the saved choice > the first face.
 * Settings writes the choice; the Ambient surface reads it whenever it mounts.
 */
import { readPref, writePref } from '../../../core/pref';
import { FACES } from './index';

// v2 (2026-11-23): DK's clock became the default; the old key is dropped so every tablet starts on it once.
var KEY = 'rz.face.v2';

export function faceIds(): string[] {
  var out: string[] = [];
  for (var i = 0; i < FACES.length; i++) out.push(FACES[i]().id);
  return out;
}

export function savedFaceId(): string | null {
  return readPref(KEY);
}

export function saveFaceId(id: string): void {
  writePref(KEY, id);
}

/** Index into FACES for an id (unknown / missing -> 0). */
export function indexOfFace(id: string | null): number {
  if (id) {
    var ids = faceIds();
    for (var i = 0; i < ids.length; i++) if (ids[i] === id) return i;
  }
  return 0;
}

export function urlParam(name: string): string | null {
  var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(window.location.search || '');
  return m ? decodeURIComponent(m[1]) : null;
}

export function chosenFaceIndex(): number {
  return indexOfFace(urlParam('face') || savedFaceId());
}
