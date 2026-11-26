/*
 * 사진 보내기, tablet side: pick → (EXIF-correct, downscale, re-encode) → upload.
 *
 * ES5 only: XHR + callbacks, no Promise/fetch. Steps:
 *   1. JPEG: read the first 128 KB (FileReader) and parse the EXIF Orientation (shared/exif.ts).
 *   2. Decode into an <img> (object URL, else data URL).
 *   3. Draw onto a canvas: long side <= 1600 px, rotated/flipped per EXIF unless the browser
 *      already auto-orients images (2x1 probe JPEG tagged "rotate 90": shows as 1x2 there).
 *      iOS 12 does not auto-orient; Safari 13.1+/Chrome 81+ do and must not be rotated twice.
 *   4. toDataURL('image/jpeg', 0.82) (canvas.toBlob is missing on iOS < 11) → bytes → Blob.
 *      Without typed arrays / atob: send the base64 text as `text/plain;base64`.
 *   5. Any failure (HEIC the browser cannot decode, memory): upload the original file when
 *      <= 12 MB (the host sniffs it and explains), otherwise report an error.
 */
import { EXIF_SCAN_BYTES, exifOrientation, fitWithin, orientationTransform } from '../../../shared/exif';

export var PHOTO_MAX_BYTES = 12 * 1024 * 1024;
var MAX_SIDE = 1600;
var QUALITY = 0.82;

// 2x1 px JPEG with EXIF Orientation 6 (built by hand, checked in headless Chrome: 1x2 there).
var PROBE =
  'data:image/jpeg;base64,' +
  '/9j/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/wAARCAABAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAw' +
  'QFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3' +
  'ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1N' +
  'XW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAEC' +
  'AxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dX' +
  'Z3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwAC' +
  'AgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCx' +
  'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD8i/EP/If1L/r5m/8A' +
  'QzWPWx4h/wCQ/qX/AF8zf+hmsev6oP7UP//Z';

export interface PhotoCallbacks {
  /** -1 while preparing, then 0..100 while uploading. */
  progress(pct: number): void;
  /** err = Korean message; result = host JSON on success. */
  done(err: string | null, result?: any): void;
}

var autoOrient: boolean | null = null;
var probeWaiters: Array<(v: boolean) => void> = [];

/** Does this browser apply EXIF orientation by itself (to <img> and drawImage)? Cached. */
export function detectAutoOrient(cb: (v: boolean) => void): void {
  if (autoOrient !== null) {
    cb(autoOrient);
    return;
  }
  probeWaiters.push(cb);
  if (probeWaiters.length > 1) return;
  var settle = function (v: boolean) {
    if (autoOrient !== null) return;
    autoOrient = v;
    var list = probeWaiters;
    probeWaiters = [];
    for (var i = 0; i < list.length; i++) list[i](v);
  };
  // fallback guess: browsers that know `image-orientation` (Safari 13.1+, Chrome 81+) auto-orient
  var guess = function (): boolean {
    var st: any = document.documentElement ? document.documentElement.style : null;
    return !!st && 'imageOrientation' in st;
  };
  try {
    var img = new Image();
    img.onload = function () {
      settle(img.width === 1 && img.height === 2);
    };
    img.onerror = function () {
      settle(guess());
    };
    img.src = PROBE;
    setTimeout(function () {
      settle(guess());
    }, 3000);
  } catch (e) {
    settle(guess());
  }
}

function readOrientation(file: File, cb: (o: number) => void): void {
  var isJpeg = /jpe?g$/i.test(file.type || '') || /\.jpe?g$/i.test((file as any).name || '');
  var w: any = window;
  if (!isJpeg || !w.FileReader || typeof Uint8Array === 'undefined') {
    cb(1);
    return;
  }
  try {
    var f: any = file;
    var head = f.slice ? f.slice(0, EXIF_SCAN_BYTES) : f.webkitSlice ? f.webkitSlice(0, EXIF_SCAN_BYTES) : null;
    if (!head) {
      cb(1);
      return;
    }
    var r = new FileReader();
    r.onload = function () {
      var o = 1;
      try {
        o = exifOrientation(new Uint8Array(r.result as ArrayBuffer));
      } catch (e) {
        o = 1;
      }
      cb(o);
    };
    r.onerror = function () {
      cb(1);
    };
    r.readAsArrayBuffer(head);
  } catch (e) {
    cb(1);
  }
}

function loadImage(file: File, cb: (err: boolean, img?: HTMLImageElement) => void): void {
  var w: any = window;
  var U = w.URL || w.webkitURL;
  var url: string | null = null;
  var finished = false;
  var img = new Image();
  var end = function (err: boolean) {
    if (finished) return;
    finished = true;
    if (url && U && U.revokeObjectURL) {
      try {
        U.revokeObjectURL(url);
      } catch (e) {
        /* ignore */
      }
    }
    cb(err, err ? undefined : img);
  };
  img.onload = function () {
    end(!(img.width > 0 && img.height > 0));
  };
  img.onerror = function () {
    end(true);
  };
  setTimeout(function () {
    end(true);
  }, 30000);
  try {
    if (U && U.createObjectURL) {
      url = U.createObjectURL(file);
      img.src = url as string;
      return;
    }
    if (!w.FileReader) {
      end(true);
      return;
    }
    var r = new FileReader();
    r.onload = function () {
      img.src = String(r.result);
    };
    r.onerror = function () {
      end(true);
    };
    r.readAsDataURL(file);
  } catch (e) {
    end(true);
  }
}

/** Draw upright and scaled; returns a JPEG data URL or null. */
function encode(img: HTMLImageElement, orientation: number): string | null {
  var w = (img as any).naturalWidth || img.width;
  var h = (img as any).naturalHeight || img.height;
  var fit = fitWithin(w, h, MAX_SIDE);
  var t = orientationTransform(orientation, fit.width, fit.height);
  var canvas = document.createElement('canvas');
  try {
    canvas.width = t.width;
    canvas.height = t.height;
    var ctx = canvas.getContext('2d');
    if (!ctx) return null;
    var m = t.m;
    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.drawImage(img, 0, 0, fit.width, fit.height);
    var url = canvas.toDataURL('image/jpeg', QUALITY);
    return url && url.indexOf('data:image/jpeg') === 0 ? url : null;
  } catch (e) {
    return null;
  } finally {
    // give the backing store back at once (old iOS keeps canvas memory around)
    canvas.width = 0;
    canvas.height = 0;
  }
}

interface Body {
  data: any;
  type: string;
}

function dataUrlBody(url: string): Body {
  var b64 = url.substring(url.indexOf(',') + 1);
  var w: any = window;
  if (typeof w.atob === 'function' && typeof Uint8Array !== 'undefined') {
    try {
      var bin = w.atob(b64);
      var u8 = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      try {
        return { data: new Blob([u8], { type: 'image/jpeg' }), type: 'image/jpeg' };
      } catch (e) {
        return { data: u8.buffer, type: 'image/jpeg' };
      }
    } catch (e2) {
      /* fall through to text */
    }
  }
  return { data: b64, type: 'text/plain;base64' };
}

function originalBody(file: File): Body | null {
  if (file.size > PHOTO_MAX_BYTES) return null;
  var t = file.type === 'image/png' || file.type === 'image/jpeg' ? file.type : 'application/octet-stream';
  return { data: file, type: t };
}

function upload(url: string, body: Body, cbs: PhotoCallbacks): void {
  var xhr = new XMLHttpRequest();
  var done = false;
  var finish = function (err: string | null, res?: any) {
    if (done) return;
    done = true;
    cbs.done(err, res);
  };
  try {
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', body.type);
    xhr.timeout = 180000;
    if (xhr.upload) {
      xhr.upload.onprogress = function (e: ProgressEvent) {
        if (e.lengthComputable && e.total > 0) cbs.progress(Math.min(100, Math.floor((e.loaded * 100) / e.total)));
      };
    }
    xhr.ontimeout = function () {
      finish('시간이 너무 오래 걸려 사진을 보내지 못했습니다.');
    };
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var res: any = null;
      try {
        res = JSON.parse(xhr.responseText);
      } catch (e) {
        res = null;
      }
      if (xhr.status === 0) finish('연결이 끊겨 사진을 보내지 못했습니다.');
      else if (res && res.ok === true) finish(null, res);
      else if (res && res.message) finish(String(res.message));
      else if (xhr.status === 413) finish('사진이 너무 큽니다 (최대 12 MB).');
      else if (xhr.status === 401) finish('이 태블릿의 연결이 풀렸습니다.');
      else if (xhr.status === 404) finish('맥의 Resurrection을 다시 시작하면 사진 보내기를 쓸 수 있습니다.');
      else finish('사진을 보내지 못했습니다 (' + xhr.status + ').');
    };
    cbs.progress(0);
    xhr.send(body.data);
  } catch (e) {
    finish('사진을 보내지 못했습니다.');
  }
}

/** Process and upload one picked file. Exactly one `done` call. */
export function sendPhoto(file: File, url: string, cbs: PhotoCallbacks): void {
  cbs.progress(-1);
  var fallback = function () {
    var b = originalBody(file);
    if (!b) {
      cbs.done('사진을 줄이지 못했고 원본이 12 MB를 넘어 보낼 수 없습니다.');
      return;
    }
    upload(url, b, cbs);
  };
  try {
    detectAutoOrient(function (auto) {
      readOrientation(file, function (orientation) {
        loadImage(file, function (err, img) {
          if (err || !img) {
            fallback();
            return;
          }
          var o = auto ? 1 : orientation;
          var w = (img as any).naturalWidth || img.width;
          var h = (img as any).naturalHeight || img.height;
          // already small, stored upright (no EXIF rotation for the receiver to get wrong) and a
          // format the host takes: send it untouched
          if ((file.type === 'image/jpeg' || file.type === 'image/png') && orientation === 1 && w <= MAX_SIDE && h <= MAX_SIDE && file.size <= 4 * 1024 * 1024) {
            upload(url, { data: file, type: file.type }, cbs);
            return;
          }
          var dataUrl = encode(img, o);
          if (!dataUrl) {
            fallback();
            return;
          }
          upload(url, dataUrlBody(dataUrl), cbs);
        });
      });
    });
  } catch (e) {
    fallback();
  }
}
