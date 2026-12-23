export async function packageFastboot(usb, runtime, strategy, paths, files) {
  if (!/^spacemit-k[13]-v[12]$/.test(strategy) || !files.has(paths.gpt))
    return (argv) => usb.execute(argv, files);

  const table = JSON.parse(await files.get(paths.gpt).text());
  const partitions = new Map();
  if (table.format === 'gpt') {
    for (const part of table.partitions) {
      const level = /^gzip-([1-9])$/.exec(part.compress);
      if (level && files.has(part.image))
        partitions.set(part.name, {
          path: part.image,
          level: Number(level[1]),
        });
    }
  }
  let gptActive = false;
  return async (argv) => {
    const [, action, partition, path] = argv;
    const entry = gptActive && action === 'flash' && partitions.get(partition);
    if (entry && entry.path === path)
      usb.trace?.(`GPT ${partition}: ${path}, gzip-${entry.level}`);
    const compress =
      entry && entry.path === path
        ? (file, options = {}) =>
            runtime.run({ kind: 'gzip', file, level: entry.level, ...options })
        : undefined;
    const result = await usb.execute(argv, files, compress);
    if (action === 'flash' && (partition === 'gpt' || partition === 'mtd'))
      gptActive =
        result.status === 0 && partition === 'gpt' && path === paths.gpt;
    if (action === 'reboot' || action === 'continue') gptActive = false;
    return result;
  };
}

export async function* gzipPayloads(file, limit, compress) {
  const alignment = 4096;
  const rawLimit = Math.floor(limit / alignment) * alignment;
  if (!rawLimit) throw Error('Fastboot download limit is too small for gzip');
  const produce = async (offset) => {
    let length = Math.min(rawLimit, file.size - offset);
    for (;;) {
      if (!length) throw Error('Fastboot download limit is too small for gzip');
      const result = await compress(file.slice(offset, offset + length), {
        offset: 0,
        rawLimit: length,
        limit,
      });
      if (result instanceof Uint8Array) {
        if (result.byteLength <= limit) {
          return { blob: new Blob([result]), consumed: length };
        }
        length = Math.floor(length / 2 / alignment) * alignment;
        continue;
      }
      const { parts, consumed } = result ?? {};
      if (!consumed)
        throw Error('Fastboot download limit is too small for gzip');
      const blob = new Blob(parts);
      if (blob.size > limit)
        throw Error('Fastboot download limit is too small for gzip');
      return { blob, consumed };
    }
  };
  let offset = 0;
  let pending = file.size > 0 ? produce(0) : null;
  try {
    while (pending) {
      const { blob, consumed } = await pending;
      pending = null;
      offset += consumed;
      if (offset < file.size) pending = produce(offset);
      yield blob;
    }
  } finally {
    pending?.catch(() => {});
  }
}
