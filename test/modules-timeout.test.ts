import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Director } from '../src/host/core/director.js';
import { LocalRoutes } from '../src/host/core/local.js';
import { ModuleHost } from '../src/host/core/modules.js';
import { StateStore } from '../src/host/core/store.js';
import type { DeviceInfo, HostModule } from '../src/host/core/types.js';
import { fakePlatform, tempDir } from './helpers.js';

const WHO: DeviceInfo = { id: 'd1', name: 'iPad', transport: 'ws', view: null, connections: 1 };

test('action timeout aborts the signal the action received (so late work can stop)', async () => {
  const keepAlive = setInterval(() => undefined, 1000); // the core's own timer is unref'd; a real server has other handles
  const dir = tempDir();
  const store = new StateStore();
  const log = { debug() {}, info() {}, warn() {}, error() {}, child() { return log; } };
  const host = new ModuleHost({
    store,
    director: new Director(store, null),
    routes: new LocalRoutes(),
    platform: fakePlatform(),
    dataRoot: dir,
    log,
    clients: () => [],
    modulesDir: join(dir, 'none'),
    actionTimeoutMs: 40,
  });
  let seen: AbortSignal | null = null;
  let abortedAt: 'running' | 'aborted' | null = null;
  const mod: HostModule = {
    id: 'slow',
    start() {},
    actions: {
      work: (_args, _who, ctx) =>
        new Promise((resolve) => {
          seen = ctx.signal;
          ctx.signal.addEventListener('abort', () => {
            abortedAt = 'aborted';
            resolve('late');
          });
          abortedAt = 'running';
        }),
      quick: (_args, _who, ctx) => ({ aborted: ctx.signal.aborted }),
    },
  };
  await host.startAll([{ module: mod, config: {} }]);
  const ack = await host.dispatch({ t: 'act', id: '1', module: 'slow', name: 'work' }, WHO);
  assert.equal(ack.ok, false);
  assert.match(String((ack as { error?: string }).error), /시간 초과/);
  assert.equal(seen!.aborted, true);
  assert.equal(abortedAt, 'aborted');
  const ok = await host.dispatch({ t: 'act', id: '2', module: 'slow', name: 'quick' }, WHO);
  assert.deepEqual(ok, { t: 'ack', id: '2', ok: true, result: { aborted: false } });
  clearInterval(keepAlive);
});
