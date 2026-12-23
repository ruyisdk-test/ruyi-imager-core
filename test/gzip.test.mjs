import { FastbootSession } from '../device/fastboot.js';
import { gzipPayloads, packageFastboot } from '../device/spacemit.js';
import '../.test-static/device-runtime/wasm_exec.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { crc32, deflateRawSync, gunzipSync } from 'node:zlib';

const go = new Go();
const { instance } = await WebAssembly.instantiate(
  await readFile(
    new URL('../.test-static/device-runtime/device.wasm', import.meta.url),
  ),
  go.importObject,
);
go.run(instance);

test('xz and lz4 images stream to the declared partition file', async () => {
  const raw = Buffer.from('ruyi\n'.repeat(128));
  for (const [extension, archive] of [
    [
      '.xz',
      '/Td6WFoAAATm1rRGBMAXgAUhARYAAAAAAAAAAG1ISvDgAn8AD10AOR1LkfN1+t3cKlTio2AAAAC9UuZ8KQ8ztwABM4AFAAAAfuGDx7HEZ/sCAAAAAARZWg==',
    ],
    ['.lz4', 'BCJNGGRApxEAAABfcnV5aQoFAP//ZVBydXlpCgAAAABJpRs4'],
  ]) {
    const writes = [],
      percentages = [];
    let writer;
    const host = {
      progress: (percent) => percentages.push(percent),
      async open(name) {
        assert.equal(name, 'disk.img');
        const output = new WritableStream({
          write: (chunk) => {
            writes.push(Buffer.from(chunk));
          },
        });
        writer = output.getWriter();
      },
      write: (chunk) => writer.write(chunk),
      close: async () => {
        assert.ok(percentages.every((percent) => percent < 100));
        await writer.close();
      },
    };
    const found = await runProvisionTask(
      {
        kind: 'extract',
        file: new Blob([Buffer.from(archive, 'base64')]),
        name: `disk.img${extension}`,
        wanted: ['disk.img'],
      },
      host,
    );
    assert.deepEqual(found, ['disk.img']);
    assert.deepEqual(Buffer.concat(writes), raw);
    assert.ok(percentages.some((percent) => percent > 0 && percent < 100));
    assert.equal(percentages.at(-1), 100);
  }
});

test('ZIP progress counts only selected output and completes after the last close', async () => {
  const file = new Blob([
    Buffer.from(
      'UEsDBBQAAAAIAHKZdV3oDyghBgAAAFAAAAAEAAAAc2tpcKuooC4AAFBLAwQUAAAACABymXVdCuqbHAUAAAADAAAAAQAAAGGrqKgAAFBLAwQUAAAACABymXVdw/7CbgUAAAAJAAAAAQAAAGKrqIACAFBLAQIUAxQAAAAIAHKZdV3oDyghBgAAAFAAAAAEAAAAAAAAAAAAAACAAQAAAABza2lwUEsBAhQDFAAAAAgAcpl1XQrqmxwFAAAAAwAAAAEAAAAAAAAAAAAAAIABKAAAAGFQSwECFAMUAAAACABymXVdw/7CbgUAAAAJAAAAAQAAAAAAAAAAAAAAgAFMAAAAYlBLBQYAAAAAAwADAJAAAABwAAAAAAA=',
      'base64',
    ),
  ]);
  const job = { kind: 'extract', name: 'images.zip', file, wanted: ['a', 'b'] };
  const events = [];
  const host = {
    open: async (name) => {
      events.push(name);
    },
    write: async () => {},
    close: async () => {
      events.push('closed');
    },
    progress: (percent) => events.push(percent),
  };
  assert.deepEqual(await runProvisionTask(job, host), job.wanted);
  assert.deepEqual(events, ['a', 25, 'closed', 'b', 99, 'closed', 100]);
  events.length = 0;
  await assert.rejects(
    runProvisionTask(job, {
      ...host,
      close: async () => {
        throw Error('disk full');
      },
    }),
    /disk full/,
  );
  assert.deepEqual(events, ['a', 25]);
});

test('ZIP extraction coalesces small flate reads into window reads', async () => {
  const raw = randomBytes(128 * 1024);
  const compressed = deflateRawSync(raw);
  const name = Buffer.from('disk.img');
  const crc = crc32(raw);

  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const cd = Buffer.alloc(46 + name.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(name.length, 28);
  name.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(local.length + compressed.length, 16);

  const blob = new Blob([local, compressed, cd, eocd]);
  let slices = 0;
  const countingFile = {
    size: blob.size,
    slice(start, end) {
      slices++;
      return blob.slice(start, end);
    },
  };
  const chunks = [];
  const found = await runProvisionTask(
    {
      kind: 'extract',
      name: 'large.zip',
      file: countingFile,
      wanted: ['disk.img'],
    },
    {
      open: async () => {},
      write: async (bytes) => {
        chunks.push(Buffer.from(bytes));
      },
      close: async () => {},
      progress: () => {},
    },
  );
  assert.deepEqual(found, ['disk.img']);
  assert.deepEqual(Buffer.concat(chunks), raw);
  // Without read-ahead caching, 128 KiB compressed data triggers 32+ 4 KiB
  // flate ReadAt calls; with the 4 MiB cache window it needs only a few slices.
  assert.ok(slices <= 4, `expected <= 4 blob slices, got ${slices}`);
});
const limit = 16384;
const paths = { gpt: 'layout.json', rootfs: 'root.ext4' };
const layout = {
  format: 'gpt',
  partitions: [{ name: 'rootfs', image: paths.rootfs, compress: 'gzip-5' }],
};

async function fixture(
  packetSize,
  raw,
  strategy = 'spacemit-k3-v1',
  downloadLimit = limit,
) {
  const trace = [];
  const usb = new FastbootSession(
    () => {},
    () => {},
    new AbortController().signal,
    (line) => trace.push(line),
  );
  const alternate = {
    alternateSetting: 0,
    interfaceClass: 255,
    interfaceSubclass: 66,
    interfaceProtocol: 3,
    endpoints: ['in', 'out'].map((direction, index) => ({
      type: 'bulk',
      direction,
      endpointNumber: index + 1,
      packetSize,
    })),
  };
  const configuration = {
    configurationValue: 1,
    interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }],
  };
  const device = {
    configuration,
    configurations: [configuration],
    opened: true,
    open: async () => {},
    claimInterface: async () => {},
    vendorId: 1,
    productId: 1,
  };
  await usb.open(device);
  const commands = [],
    payloads = [],
    levels = [];
  usb.command = async (command) => {
    commands.push(command);
    if (command === 'getvar:max-download-size') return String(downloadLimit);
    if (device.failAt === payloads.length && command.startsWith('flash:'))
      throw Error('USB disconnected');
    return '';
  };
  usb.download = async (file) => {
    assert.ok(file.size <= downloadLimit);
    payloads.push(Buffer.from(await file.arrayBuffer()));
  };
  const runtime = {
    run: async (job) => {
      levels.push(job.level);
      return runProvisionTask(job, {});
    },
  };
  const files = new Map([
    [paths.gpt, new Blob([JSON.stringify(layout)])],
    [paths.rootfs, new Blob([raw])],
  ]);
  const execute = await packageFastboot(usb, runtime, strategy, paths, files);
  const flash = (partition, path) =>
    execute(['fastboot', 'flash', partition, path]);
  return { device, commands, payloads, levels, flash, trace };
}

test('USB 2 Bianbu writes independent gzip members at aligned partition offsets', async () => {
  const raw = randomBytes(limit * 3 + 193);
  const { flash, payloads, levels, commands, trace } = await fixture(512, raw);
  await flash('gpt', paths.gpt);
  await flash('rootfs', paths.rootfs);
  const blocks = payloads.slice(1).map((bytes) => gunzipSync(bytes));
  assert.ok(blocks.length > 1);
  for (const block of blocks.slice(0, -1)) assert.equal(block.length % 4096, 0);
  assert.deepEqual(Buffer.concat(blocks), raw);
  assert.ok(trace.includes('GPT rootfs: root.ext4, gzip-5'));
  assert.ok(
    trace.some(
      (line) => line.startsWith('rootfs: image=') && line.endsWith('gzip=on'),
    ),
  );
  assert.deepEqual(new Set(levels), new Set([5]));
  assert.equal(
    commands.filter((command) => command === 'flash:rootfs').length,
    blocks.length,
  );
});

test('USB speed, strategy, layout and sparse magic gate compression', async () => {
  const raw = Buffer.alloc(4096, 1);
  for (const condition of [
    'usb3',
    'unknown-speed',
    'unmarked',
    'wrong-path',
    'no-gpt',
    'mtd',
    'other-strategy',
    'sparse',
  ]) {
    const data = Buffer.from(raw);
    if (condition === 'sparse') data.writeUInt32LE(0xed26ff3a);
    const { flash, levels, payloads, trace } = await fixture(
      condition === 'usb3'
        ? 1024
        : condition === 'unknown-speed'
          ? undefined
          : 512,
      data,
      condition === 'other-strategy' ? 'std-fastboot-v1' : 'spacemit-k1-v1',
    );
    if (condition !== 'no-gpt') await flash('gpt', paths.gpt);
    if (condition === 'mtd') await flash('mtd', paths.gpt);
    await flash(
      condition === 'unmarked' ? 'uboot' : 'rootfs',
      condition === 'wrong-path' ? paths.gpt : paths.rootfs,
    );
    assert.equal(levels.length, 0, condition);
    assert.match(
      trace.findLast((line) => line.includes('gzip=off')),
      /gzip=off \(.+\)/,
      condition,
    );
    assert.deepEqual(
      payloads.at(-1),
      condition === 'wrong-path' ? Buffer.from(JSON.stringify(layout)) : data,
      condition,
    );
  }
});

test('lost flash acknowledgement stops gzip without resending the block', async () => {
  const { device, flash, commands, payloads, trace } = await fixture(
    512,
    Buffer.alloc(limit * 4),
  );
  await flash('gpt', paths.gpt);
  device.failAt = 3;
  await assert.rejects(flash('rootfs', paths.rootfs), /USB disconnected/);
  assert.equal(payloads.length, 3);
  assert.match(
    trace.at(-1),
    /ERROR fastboot flash rootfs root.ext4 \(chunk 2\): USB disconnected/,
  );
  assert.equal(
    commands.filter((command) => command === 'flash:rootfs').length,
    2,
  );
});

test('gzip payloads use device max-download-size beyond 16 MiB without splitting unnecessarily', async () => {
  const bigLimit = 32 * 1024 * 1024;
  const raw = Buffer.alloc(24 * 1024 * 1024, 0x5a);
  const { flash, payloads, commands } = await fixture(
    512,
    raw,
    'spacemit-k1-v1',
    bigLimit,
  );
  await flash('gpt', paths.gpt);
  await flash('rootfs', paths.rootfs);
  assert.equal(
    commands.filter((command) => command === 'flash:rootfs').length,
    1,
  );
  const decompressed = gunzipSync(payloads[1]);
  assert.equal(decompressed.length, raw.length);
  assert.ok(decompressed.equals(raw));
});

test('gzipPayloads falls back cleanly if a cached runtime returns Uint8Array', async () => {
  const raw = randomBytes(limit * 2 + 123);
  const blocks = [];
  for await (const payload of gzipPayloads(new Blob([raw]), limit, (slice) =>
    runProvisionTask({ kind: 'gzip', file: slice, level: 5 }, {}),
  )) {
    assert.ok(payload.size <= limit);
    blocks.push(gunzipSync(Buffer.from(await payload.arrayBuffer())));
  }
  assert.deepEqual(Buffer.concat(blocks), raw);
});
