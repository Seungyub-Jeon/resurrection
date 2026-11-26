import { networkInterfaces } from 'node:os';
import { renderANSI, renderSVG, renderUnicodeCompact } from 'uqr';
import { collectLanAddresses, primaryAddress, type LanAddress } from '../doctor-logic.js';

/**
 * QR code for the terminal. ANSI mode paints explicit black/white
 * backgrounds so it scans on both dark and light terminal themes.
 */
export function renderQr(text: string, ansi: boolean = !!process.stdout.isTTY): string {
  return ansi ? renderANSI(text, { ecc: 'M', border: 2 }) : renderUnicodeCompact(text, { ecc: 'M', border: 2 });
}

/**
 * QR code as an SVG string for the Mac-side pairing page. Black on white with a
 * quiet zone regardless of the page theme (scanners want dark-on-light).
 */
export function renderQrSvg(text: string): string {
  return renderSVG(text, { ecc: 'M', border: 2, pixelSize: 10, whiteColor: '#ffffff', blackColor: '#000000' });
}

/**
 * Non-loopback IPv4 addresses ranked like `npm run doctor` (doctor-logic):
 * private ranges on real interfaces first, VPN/virtual next, link-local last.
 */
export function rankedLanAddresses(ifs: Parameters<typeof collectLanAddresses>[0] = networkInterfaces() as any): LanAddress[] {
  const all = collectLanAddresses(ifs);
  const primary = primaryAddress(all);
  return primary ? [primary, ...all.filter((a) => a !== primary)] : all;
}

/** IPv4 LAN addresses, best first, for building the pairing URL. */
export function lanAddresses(): string[] {
  return rankedLanAddresses().map((a) => a.address);
}

/** Base URLs a tablet can use to reach a server bound to `host:port`. */
export function baseUrls(host: string, port: number): string[] {
  if (host === '0.0.0.0' || host === '::' || host === '') {
    const lan = lanAddresses().map((ip) => `http://${ip}:${port}`);
    return lan.length ? lan : [`http://127.0.0.1:${port}`];
  }
  return [`http://${host.includes(':') ? `[${host}]` : host}:${port}`];
}
