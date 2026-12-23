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
  const rawLimit =
    Math.floor(Math.min(limit, 256 * 1024 * 1024) / alignment) * alignment;
  const compressedLimit = Math.min(limit, 128 * 1024 * 1024);
  if (!rawLimit) throw Error('Fastboot download limit is too small for gzip');
  const nextChunk = (offset) =>
    compress(file, { offset, rawLimit, limit: compressedLimit });
  let offset = 0;
  let pending = file.size > 0 ? nextChunk(0) : null;
  try {
    while (pending) {
      const { parts, consumed } = await pending;
      pending = null;
      if (!consumed)
        throw Error('Fastboot download limit is too small for gzip');
      offset += consumed;
      const blob = new Blob(parts);
      if (blob.size > limit)
        throw Error('Fastboot download limit is too small for gzip');
      if (offset < file.size) pending = nextChunk(offset);
      yield blob;
    }
  } finally {
    pending?.catch(() => {});
  }
}
