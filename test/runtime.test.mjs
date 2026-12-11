import assert from 'node:assert/strict';
import test from 'node:test';
import { ProvisionRuntime } from '../device/runtime.js';

test('the runtime client keeps the worker protocol and explicit URLs', async (context) => {
  const posted = [];
  class WorkerStub {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
    }
    postMessage(message) {
      posted.push(message);
    }
    terminate() {}
  }
  globalThis.Worker = WorkerStub;
  globalThis.location = { origin: 'https://ruyisdk.org' };
  context.after(() => {
    delete globalThis.Worker;
    delete globalThis.location;
  });

  const controller = new AbortController();
  const progress = [];
  const runtime = new ProvisionRuntime({
    base: '/en/',
    api: '/en/data/api/api_packages_index/',
    log: assert.fail,
    signal: controller.signal,
  });
  assert.equal(runtime.worker.url, 'https://ruyisdk.org/en/device-worker.js');
  assert.equal(runtime.api, 'https://ruyisdk.org/en/data/api/api_packages_index/');
  assert.equal(runtime.base, 'https://ruyisdk.org/en/');

  const logs = [];
  const traced = new ProvisionRuntime({
    base: 'https://ruyisdk.org/',
    api: 'https://ruyisdk.org/data/api/api_packages_index/',
    log: (line) => logs.push(line),
    signal: controller.signal,
    trace: (line) => logs.push(`trace ${line}`),
  });
  const job = { kind: 'extract' };
  const pending = traced.run(job, undefined, (percent) => progress.push(percent));
  assert.deepEqual(posted.at(-1), {
    id: 1,
    reportProgress: true,
    api: 'https://ruyisdk.org/data/api/api_packages_index/',
    runtimeURL: 'https://ruyisdk.org/device-runtime/',
    job,
  });
  traced.worker.onmessage({ data: { id: 1, percent: 42 } });
  traced.worker.onmessage({ data: { id: 1, level: 'D', log: 'hidden' } });
  traced.worker.onmessage({ data: { id: 1, level: 'I', log: 'shown' } });
  traced.worker.onmessage({ data: { id: 1, result: ['disk.img'] } });
  assert.deepEqual(await pending, ['disk.img']);
  assert.deepEqual(progress, [42]);
  assert.deepEqual(logs, ['trace Starlark [D]: hidden', 'trace Starlark [I]: shown', 'shown']);

  controller.abort();
  await assert.rejects(traced.run({ kind: 'warmup' }), /Session closed/);
});
