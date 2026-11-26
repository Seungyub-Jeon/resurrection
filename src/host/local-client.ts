/*
 * Client for the running server's local zone, used by `npm run pair|devices|revoke`
 * and `npm run doctor`. Requests are signed (the secret is never sent) and a
 * response is only trusted when its X-RZ-Proof shows the server knows the same
 * secret (core/local-proof.ts). Failures are classified so the commands can say
 * what is wrong in plain words and what to do next.
 */
import { request } from 'node:http';
import { PROOF_HEADER, signedHeaders, verifyProof } from './core/local-proof.js';
import { portSourceKo, type PortChoice } from './runtime.js';

export type LocalOutcome =
  /** A proven answer from our server (any status). */
  | { kind: 'ok'; status: number; body: any }
  /** Nothing listens on the port. */
  | { kind: 'down' }
  /** A Resurrection server answered, but it proves a different secret: another RESURRECTION_HOME. */
  | { kind: 'other-home'; status: number }
  /** A Resurrection server too old to know signed requests (answered "local secret required" without proof). */
  | { kind: 'old-server'; status: number }
  /** Something answered without any proof: another program on that port. */
  | { kind: 'not-resurrection'; status: number }
  | { kind: 'timeout' }
  | { kind: 'error'; message: string };

export interface LocalCallOptions {
  port: number;
  secret: string;
  method: string;
  path: string;
  body?: string;
  timeoutMs?: number;
}

export function localCall(o: LocalCallOptions): Promise<LocalOutcome> {
  const body = o.body ?? '';
  const auth = signedHeaders(o.secret, o.method, o.path, body);
  const nonce = auth['X-RZ-Auth-Nonce']!;
  const headers: Record<string, string | number> = { ...auth };
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: o.port, method: o.method, path: o.path, headers, timeout: o.timeoutMs ?? 5000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const status = res.statusCode ?? 0;
        resolve(classify(o.secret, nonce, status, raw, res.headers[PROOF_HEADER]));
      });
      res.on('error', (e) => resolve({ kind: 'error', message: e.message }));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ kind: 'timeout' });
    });
    req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED' ? { kind: 'down' } : { kind: 'error', message: e.message }));
    req.end(body || undefined);
  });
}

export function classify(secret: string, nonce: string, status: number, raw: Buffer, proof: string | string[] | undefined): LocalOutcome {
  let body: any = null;
  try {
    body = JSON.parse(raw.toString('utf8') || 'null');
  } catch {
    body = raw.toString('utf8');
  }
  if (verifyProof(secret, nonce, status, raw, proof)) return { kind: 'ok', status, body };
  if (proof !== undefined) return { kind: 'other-home', status };
  // A server with another secret refuses our signature and (rightly) proves nothing:
  // its refusal is recognisable but unproven, so it only picks the explanation, never trust.
  if (body && typeof body === 'object' && body.app === 'resurrection' && body.error === 'bad local signature') return { kind: 'other-home', status };
  if (body && typeof body === 'object' && body.ok === false && /^local secret required$|^bad local secret$/.test(String(body.error))) return { kind: 'old-server', status };
  return { kind: 'not-resurrection', status };
}

/** Plain-language explanation and next step for a failed call. Lines, no leading spaces. */
export function explainFailure(o: Exclude<LocalOutcome, { kind: 'ok' }>, choice: PortChoice, home: string): string[] {
  const where = `127.0.0.1:${choice.port}`;
  const from = `(포트는 ${portSourceKo(choice.source)}에서 정했습니다)`;
  switch (o.kind) {
    case 'down': {
      const lines = [`Resurrection이 꺼져 있습니다: ${where}에서 아무도 응답하지 않습니다 ${from}.`];
      if (choice.source === 'flag') lines.push('다음: --port 값이 Resurrection을 띄운 포트와 같은지 확인하세요. Resurrection이 이 홈으로 실행 중이면 --port 없이 실행해 보세요.');
      else lines.push('다음: npm start 로 Resurrection을 실행하세요. 자동 시작을 쓰면 npm run autostart -- status 로 상태와 로그를 확인하세요.');
      lines.push(`(지금 홈: ${home}. 다른 홈으로 Resurrection을 띄웠다면 같은 RESURRECTION_HOME 으로 이 명령을 실행하세요.)`);
      return lines;
    }
    case 'other-home':
      return [
        `${where}의 Resurrection은 다른 홈 폴더로 실행 중입니다(연결 정보가 다릅니다).`,
        `지금 이 명령의 홈: ${home}`,
        '다음: 그 Resurrection을 띄운 RESURRECTION_HOME 으로 이 명령을 다시 실행하거나, Resurrection을 이 홈으로 다시 시작하세요.',
      ];
    case 'old-server':
      return [`${where}의 Resurrection이 이 명령보다 오래된 버전입니다(서명된 요청을 모릅니다).`, '다음: Resurrection을 다시 시작하세요(npm start, 자동 시작이면 npm run autostart -- install).'];
    case 'not-resurrection':
      return [
        `${where}에서 응답한 프로그램이 Resurrection이라는 증명을 내놓지 않았습니다(HTTP ${o.status}). 다른 프로그램이 이 포트를 쓰고 있거나 포트가 다릅니다 ${from}.`,
        '다음: npm run doctor 로 확인하고, 필요하면 --port 로 Resurrection의 포트를 지정하세요.',
      ];
    case 'timeout':
      return [`${where}가 제때 응답하지 않습니다.`, '다음: Resurrection을 띄운 터미널(또는 로그)을 확인하고, 멈춰 있으면 다시 시작하세요.'];
    case 'error':
      return [`${where}에 요청하지 못했습니다: ${o.message}`];
  }
}

/** Short reason for a proven non-2xx answer (`{ok:false,error}` from our own server). */
export function explainServerError(status: number, body: any): string {
  const err = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : '';
  if (status === 404) return 'Resurrection이 이 요청을 모릅니다(Resurrection이 이 명령보다 오래된 버전일 수 있습니다. Resurrection을 다시 시작하세요).';
  if (err === 'stale local signature') return '이 맥의 시계와 서명 시각이 맞지 않습니다. 다시 실행해 보세요.';
  if (err === 'origin not allowed') return '요청의 출처(Origin)가 허용 목록에 없습니다.';
  return `Resurrection이 요청을 거절했습니다(HTTP ${status}${err ? `, ${err}` : ''}).`;
}
