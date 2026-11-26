/*
 * JPEG EXIF orientation, shared by host tests and the ES5 tablet bundle.
 *
 * Like protocol.ts this file is compiled into BOTH the Node host and the ES5
 * client: no imports, no ES2015 runtime APIs, plain `var`/`function` only.
 * It works on any indexable byte sequence (Uint8Array, Buffer, number[]), so
 * the client can feed it the first 128 KB of a File read as an ArrayBuffer.
 */

/** Bytes worth reading from the start of a JPEG to find its EXIF block. */
export var EXIF_SCAN_BYTES = 128 * 1024;

interface Bytes {
  length: number;
  [i: number]: number;
}

function u16(b: Bytes, o: number, little: boolean): number {
  return little ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
}

function u32(b: Bytes, o: number, little: boolean): number {
  // multiply instead of << 24 so the result stays positive
  return little ? b[o] + (b[o + 1] << 8) + (b[o + 2] << 16) + b[o + 3] * 16777216 : b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
}

/**
 * EXIF Orientation tag (0x0112) of a JPEG: 1..8. Returns 1 ("as stored") when the
 * bytes are not a JPEG, have no EXIF block, are truncated or malformed. Never throws.
 */
export function exifOrientation(b: Bytes): number {
  try {
    var n = b.length;
    if (n < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1;
    var o = 2;
    while (o + 4 <= n) {
      if (b[o] !== 0xff) return 1;
      var marker = b[o + 1];
      if (marker === 0xff) {
        o++; // fill byte
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return 1; // end of image / start of scan: no EXIF before pixels
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        o += 2; // markers without a length
        continue;
      }
      var len = (b[o + 2] << 8) | b[o + 3];
      if (len < 2) return 1;
      if (marker === 0xe1 && isExifHeader(b, o + 4)) {
        // bounded by the segment, or by what was read when the segment runs past it
        return fromTiff(b, o + 10, o + 2 + len);
      }
      o += 2 + len;
    }
  } catch (e) {
    /* malformed: treat as unrotated */
  }
  return 1;
}

function isExifHeader(b: Bytes, o: number): boolean {
  // "Exif\0\0"
  return o + 6 <= b.length && b[o] === 0x45 && b[o + 1] === 0x78 && b[o + 2] === 0x69 && b[o + 3] === 0x66 && b[o + 4] === 0 && b[o + 5] === 0;
}

function fromTiff(b: Bytes, tiff: number, end: number): number {
  if (end > b.length) end = b.length;
  if (tiff + 8 > end) return 1;
  var little: boolean;
  if (b[tiff] === 0x49 && b[tiff + 1] === 0x49) little = true;
  else if (b[tiff] === 0x4d && b[tiff + 1] === 0x4d) little = false;
  else return 1;
  if (u16(b, tiff + 2, little) !== 42) return 1;
  var ifd = tiff + u32(b, tiff + 4, little);
  if (ifd < tiff + 8 || ifd + 2 > end) return 1;
  var count = u16(b, ifd, little);
  for (var i = 0; i < count; i++) {
    var e = ifd + 2 + i * 12;
    if (e + 12 > end) return 1;
    if (u16(b, e, little) !== 0x0112) continue;
    var type = u16(b, e + 2, little);
    var v = type === 3 ? u16(b, e + 8, little) : type === 4 ? u32(b, e + 8, little) : 0;
    return v >= 1 && v <= 8 ? v : 1;
  }
  return 1;
}

/**
 * Canvas setup that shows an image of `w`×`h` stored pixels upright for an EXIF
 * orientation: the output canvas size and the `ctx.transform(a, b, c, d, e, f)`
 * to apply before `ctx.drawImage(img, 0, 0, w, h)`.
 */
export function orientationTransform(orientation: number, w: number, h: number): { width: number; height: number; m: number[] } {
  switch (orientation) {
    case 2:
      return { width: w, height: h, m: [-1, 0, 0, 1, w, 0] };
    case 3:
      return { width: w, height: h, m: [-1, 0, 0, -1, w, h] };
    case 4:
      return { width: w, height: h, m: [1, 0, 0, -1, 0, h] };
    case 5:
      return { width: h, height: w, m: [0, 1, 1, 0, 0, 0] };
    case 6:
      return { width: h, height: w, m: [0, 1, -1, 0, h, 0] };
    case 7:
      return { width: h, height: w, m: [0, -1, -1, 0, h, w] };
    case 8:
      return { width: h, height: w, m: [0, -1, 1, 0, 0, w] };
    default:
      return { width: w, height: h, m: [1, 0, 0, 1, 0, 0] };
  }
}

/** Scale `w`×`h` down (never up) so the long side is at most `max`; integer pixels, at least 1. */
export function fitWithin(w: number, h: number, max: number): { width: number; height: number } {
  var long = w > h ? w : h;
  if (!(long > max)) return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
  var s = max / long;
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
}
