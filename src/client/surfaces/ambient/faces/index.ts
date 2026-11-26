/*
 * Registered clock faces, in the order Settings shows them. Adding a face = one import + one entry below.
 */
import type { ClockFace } from './types';
import { createRedrawFace } from './redraw';
import { createFlipFace } from './flip';
import { createClockclockFace } from './clockclock';
import { createPendulumFace } from './pendulum';
import { createTapeFace } from './tape';
import { createGridFace } from './grid';

/*
 * RULE: new faces go into DEV_FACES. They are reachable only with ?facetest=1 or ?face=<id> (fixtures,
 * check:layout, shoot-face). The orchestrator promotes a face to LIVE_FACES after reviewing it; the
 * user's tablet runs every build, so an unfinished face must never be selectable there.
 */
// The first face is the default (no saved choice) and the fallback when another face fails: DK's clock (redraw).
var LIVE_FACES: Array<() => ClockFace> = [createRedrawFace, createFlipFace, createClockclockFace, createPendulumFace, createTapeFace, createGridFace];

var DEV_FACES: Array<() => ClockFace> = [
  createRedrawFace,
  createFlipFace,
  createClockclockFace,
  createPendulumFace,
  createTapeFace,
  createGridFace,
];

var devMode = /[?&](facetest|face)=/.test((typeof window !== 'undefined' && window.location && window.location.search) || '');

/** Faces the UI may show: live ones, or everything in test mode. */
export var FACES: Array<() => ClockFace> = devMode ? DEV_FACES : LIVE_FACES;
