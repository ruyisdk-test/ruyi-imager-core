import { gzipPayloads } from './spacemit.js';
import { flashPayloads } from './sparse.js';

const filter = { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03 };
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
class RemoteFailure extends Error {}
const maxInfoPackets = 128;

function hex2(value) {
  return value == null ? '??' : value.toString(16).padStart(2, '0');
}

function formatError(error) {
  if (!error) return 'unknown';
  const name = error.name ? `${error.name}: ` : '';
  return `${name}${error.message ?? String(error)}`;
}

function hexPreview(view, limit = 64) {
  if (!view) return 'null';
  const bytes = new Uint8Array(
    view.buffer,
    view.byteOffset,
    Math.min(view.byteLength, limit),
  );
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
    ' ',
  );
  return view.byteLength > limit ? `${hex} ...` : hex;
}

function describeDevice(device) {
  if (!device) return 'null';
  const vid = device.vendorId?.toString(16).padStart(4, '0') ?? '????';
  const pid = device.productId?.toString(16).padStart(4, '0') ?? '????';
  const activeCfg = device.configuration?.configurationValue ?? 'null';
  const configs = (device.configurations ?? [])
    .map((cfg) => {
      const ifaces = (cfg.interfaces ?? [])
        .map((iface) => {
          const alts = (iface.alternates ?? [])
            .map((alt) => {
              const eps = (alt.endpoints ?? [])
                .map(
                  (ep) =>
                    `${ep.direction}:${ep.type}#${ep.endpointNumber}(${ep.packetSize}B)`,
                )
                .join(',');
              return `alt${alt.alternateSetting}[${hex2(alt.interfaceClass)}/${hex2(alt.interfaceSubclass)}/${hex2(alt.interfaceProtocol)} ${eps}]`;
            })
            .join('|');
          return `if${iface.interfaceNumber}(claimed=${iface.claimed},curAlt=${iface.alternate?.alternateSetting ?? 'null'}){${alts}}`;
        })
        .join(';');
      return `cfg${cfg.configurationValue}[${ifaces}]`;
    })
    .join(' ');
  return `${vid}:${pid} mfg=${JSON.stringify(device.manufacturerName ?? '')} prod=${JSON.stringify(device.productName ?? '')} sn=${JSON.stringify(device.serialNumber ?? '')} usb=${device.usbVersionMajor ?? '?'}.${device.usbVersionMinor ?? '?'}.${device.usbVersionSubminor ?? '?'} cls=${hex2(device.deviceClass)}/${hex2(device.deviceSubclass)}/${hex2(device.deviceProtocol)} opened=${device.opened} activeCfg=${activeCfg} configs=[${configs}]`;
}

async function gzipSkipReason(session, file, compress) {
  if (!compress) return 'no matching gzip rule';
  if (!session.usb2Bulk) return 'USB 2 bulk connection not detected';
  if (!session.reportedLimit) return 'device download limit unknown';
  if (session.limit < 8192) return 'device download limit too small';
  if (file.size < 4) return 'image too small';
  const header = new DataView(await file.slice(0, 4).arrayBuffer());
  return header.getUint32(0, true) === 0xed26ff3a
    ? 'Android sparse image'
    : null;
}

export class FastbootSession {
  constructor(changed, log, signal, trace = () => {}) {
    this.changed = changed;
    this.log = log;
    this.trace = trace;
    this.signal = signal;
    this.label = 'Disconnected';
    this.acceptSelection = true;
    this.disconnect = (event) => {
      this.debug(
        `disconnect event: ${event.device?.vendorId?.toString(16) ?? '?'}:${event.device?.productId?.toString(16) ?? '?'} matched=${event.device === this.device} opened=${event.device?.opened}`,
      );
      if (event.device === this.device) {
        this.device = null;
        this.inputPacketSize = null;
        this.limit = null;
        this.status('Disconnected');
      }
    };
    navigator.usb?.addEventListener('disconnect', this.disconnect);
  }
  debug(message) {
    this.trace(`[DBG] USB ${message}`);
    globalThis.console?.log?.(`[fastboot] ${message}`);
  }
  status(label) {
    this.label = label;
    this.trace(`USB: ${label}`);
    this.changed();
  }
  confirmTarget(device, reconfirm) {
    if (!device || this.device !== device || !device.opened)
      throw Error('The device disconnected before confirmation');
    this.confirmedDevice = device;
    this.reconfirm = reconfirm;
  }
  async select() {
    if (!this.acceptSelection || this.selecting) return;
    this.selecting = true;
    try {
      this.debug(
        `select(): requestDevice(filter=${hex2(filter.classCode)}/${hex2(filter.subclassCode)}/${hex2(filter.protocolCode)})`,
      );
      const device = await navigator.usb.requestDevice({ filters: [filter] });
      this.debug(`select(): picked ${describeDevice(device)}`);
      this.signal.throwIfAborted();
      if (this.device && this.device !== device) {
        this.debug('select(): closing previous device');
        await this.device.close();
      }
      await this.open(device);
    } catch (error) {
      this.debug(`select() failed: ${formatError(error)}`);
      throw error;
    } finally {
      this.selecting = false;
      this.changed();
    }
  }
  async open(device) {
    let stage = 'device.open';
    this.debug(
      `open(): start stage=${stage} ${describeDevice(device)}`,
    );
    try {
      await device.open();
      this.debug(
        `open(): device.open() ok opened=${device.opened} activeCfg=${device.configuration?.configurationValue ?? 'null'}`,
      );
      stage = 'match-interface';
      let match;
      for (const config of device.configurations)
        for (const iface of config.interfaces)
          for (const alt of iface.alternates) {
            if (
              alt.interfaceClass !== filter.classCode ||
              alt.interfaceSubclass !== filter.subclassCode ||
              alt.interfaceProtocol !== filter.protocolCode
            )
              continue;
            const bulk = alt.endpoints.filter(
              (endpoint) => endpoint.type === 'bulk',
            );
            const input = bulk.find((endpoint) => endpoint.direction === 'in'),
              output = bulk.find((endpoint) => endpoint.direction === 'out');
            if (input && output) match = { config, iface, alt, input, output };
          }
      if (!match) throw Error('No fastboot bulk interface on this device');
      this.debug(
        `open(): matched cfg=${match.config.configurationValue} iface=${match.iface.interfaceNumber} alt=${match.alt.alternateSetting} IN=EP${match.input.endpointNumber}(${match.input.packetSize}B) OUT=EP${match.output.endpointNumber}(${match.output.packetSize}B)`,
      );
      stage = 'selectConfiguration';
      if (
        device.configuration?.configurationValue !==
        match.config.configurationValue
      ) {
        this.debug(
          `open(): calling selectConfiguration(${match.config.configurationValue}) (current=${device.configuration?.configurationValue ?? 'null'})`,
        );
        await device.selectConfiguration(match.config.configurationValue);
        this.debug(
          `open(): selectConfiguration ok activeCfg=${device.configuration?.configurationValue ?? 'null'}`,
        );
      } else {
        this.debug(
          `open(): selectConfiguration skipped (already ${device.configuration?.configurationValue})`,
        );
      }
      stage = 'claimInterface';
      this.debug(`open(): calling claimInterface(${match.iface.interfaceNumber})`);
      await device.claimInterface(match.iface.interfaceNumber);
      this.debug(`open(): claimInterface(${match.iface.interfaceNumber}) ok`);
      stage = 'selectAlternateInterface';
      const currentAlt = device.configuration.interfaces.find(
        (item) => item.interfaceNumber === match.iface.interfaceNumber,
      ).alternate.alternateSetting;
      if (match.alt.alternateSetting !== currentAlt) {
        this.debug(
          `open(): calling selectAlternateInterface(${match.iface.interfaceNumber}, ${match.alt.alternateSetting}) (current=${currentAlt})`,
        );
        await device.selectAlternateInterface(
          match.iface.interfaceNumber,
          match.alt.alternateSetting,
        );
        this.debug('open(): selectAlternateInterface ok');
      } else {
        this.debug(
          `open(): selectAlternateInterface skipped (already ${currentAlt})`,
        );
      }
      this.signal.throwIfAborted();
      this.device = device;
      this.lastDevice = device;
      this.input = match.input.endpointNumber;
      this.inputPacketSize = match.input.packetSize || 64;
      this.output = match.output.endpointNumber;
      this.usb2Bulk =
        [8, 16, 32, 64, 512].includes(match.output.packetSize) &&
        [8, 16, 32, 64, 512].includes(match.input.packetSize);
      this.limit = null;
      this.status(
        `${device.productName || 'Fastboot'} · ${device.vendorId.toString(16)}:${device.productId.toString(16)}${device.serialNumber ? ` · ${device.serialNumber}` : ''}`,
      );
      this.trace(
        `USB bulk: IN ${this.input} (${match.input.packetSize ?? '?'} B), OUT ${this.output} (${match.output.packetSize ?? '?'} B)`,
      );
    } catch (error) {
      this.debug(
        `open(): FAILED at stage=${stage}: ${formatError(error)} (opened=${device.opened}, activeCfg=${device.configuration?.configurationValue ?? 'null'})`,
      );
      await device.close().catch(() => {});
      throw error;
    }
  }
  async ready() {
    if (this.device?.opened) return;
    this.acceptSelection = true;
    this.status('Waiting for the board to reconnect in fastboot mode');
    this.log(
      'Waiting for Fastboot to reconnect. After a reboot, the board may appear under a new USB name or ID. If it does, click “Connect board”, select the new entry for this board, and confirm to continue.',
    );
    const deadline = Date.now() + 120000;
    let lastError;
    let lastScan;
    while (!this.device?.opened) {
      this.signal.throwIfAborted();
      if (Date.now() > deadline) throw Error('Timed out waiting for the board');
      const previous = this.lastDevice;
      const devices =
        previous && !this.selecting ? await navigator.usb.getDevices() : [];
      const authorized = Boolean(previous && devices.includes(previous));
      if (previous && !this.selecting) {
        const scan = `${devices.length}:${devices.map((d) => `${d.vendorId.toString(16)}:${d.productId.toString(16)}(opened=${d.opened},same=${d === previous})`).join(',')}`;
        if (scan !== lastScan) {
          this.debug(`ready(): getDevices -> ${scan}`);
          lastScan = scan;
        }
      }
      if (
        authorized &&
        !this.selecting &&
        !this.device?.opened &&
        this.lastDevice === previous
      ) {
        this.selecting = true;
        try {
          await this.open(previous);
        } catch (error) {
          if (error.message !== lastError)
            this.trace(`USB reconnect: ${error.message}`);
          lastError = error.message;
        } finally {
          this.selecting = false;
        }
      }
      if (!this.device?.opened)
        await new Promise((resolve) => setTimeout(resolve, 400));
    }
    this.acceptSelection = false;
    this.changed();
  }
  async send(bytes) {
    this.signal.throwIfAborted();
    if (this.confirmedDevice && this.device !== this.confirmedDevice)
      throw Error('USB target changed before transfer');
    const started = Date.now();
    let result;
    try {
      result = await this.device.transferOut(this.output, bytes);
    } catch (error) {
      this.debug(
        `transferOut(EP${this.output}, ${bytes.byteLength}B) THREW after ${Date.now() - started}ms: ${formatError(error)} (opened=${this.device?.opened}, activeCfg=${this.device?.configuration?.configurationValue ?? 'null'})`,
      );
      throw error;
    }
    const elapsed = Date.now() - started;
    if (
      bytes.byteLength <= 64 ||
      result.status !== 'ok' ||
      result.bytesWritten !== bytes.byteLength ||
      elapsed > 500
    ) {
      this.debug(
        `transferOut(EP${this.output}, ${bytes.byteLength}B) -> status=${result.status} written=${result.bytesWritten} (${elapsed}ms)`,
      );
    }
    if (result.status !== 'ok' || result.bytesWritten !== bytes.byteLength)
      throw Error(
        `Incomplete USB write (status=${result.status}, written=${result.bytesWritten}/${bytes.byteLength})`,
      );
  }
  async response() {
    const info = [];
    const readSize = Math.max(64, this.inputPacketSize || 64);
    for (;;) {
      this.signal.throwIfAborted();
      const started = Date.now();
      this.debug(
        `transferIn(EP${this.input}, ${readSize}B) start (opened=${this.device?.opened}, activeCfg=${this.device?.configuration?.configurationValue ?? 'null'})`,
      );
      let result;
      try {
        result = await this.device.transferIn(this.input, readSize);
      } catch (error) {
        this.debug(
          `transferIn(EP${this.input}, ${readSize}B) THREW after ${Date.now() - started}ms: ${formatError(error)} (opened=${this.device?.opened}, activeCfg=${this.device?.configuration?.configurationValue ?? 'null'})`,
        );
        throw error;
      }
      const elapsed = Date.now() - started;
      const len = result.data?.byteLength ?? -1;
      const packet = result.data ? decoder.decode(result.data) : '';
      this.debug(
        `transferIn(EP${this.input}, ${readSize}B) -> status=${result.status} len=${len} (${elapsed}ms) hex=[${hexPreview(result.data)}] text=${JSON.stringify(packet.split('\0', 1)[0])}`,
      );
      if (
        result.status !== 'ok' ||
        !result.data ||
        result.data.byteLength < 4 ||
        result.data.byteLength > readSize
      )
        throw Error(
          `Invalid fastboot reply (status=${result.status}, len=${len})`,
        );
      const type = packet.slice(0, 4),
        value = packet.slice(4).split('\0', 1)[0];
      this.trace(`← ${type}${value ? ` ${value}` : ''}`);
      if (type === 'INFO' || type === 'TEXT') {
        if (info.length >= maxInfoPackets)
          throw Error('Too many fastboot informational replies');
        info.push(value);
        this.log(value);
        continue;
      }
      if (type === 'FAIL') throw new RemoteFailure(value);
      if (type !== 'OKAY' && type !== 'DATA')
        throw Error(`Unexpected fastboot response ${type}`);
      return { type, value, info };
    }
  }
  async query(text, expected = 'OKAY') {
    const bytes = encoder.encode(text);
    if (bytes.length > 64) throw Error('Fastboot command exceeds 64 bytes');
    this.trace(`→ ${text}`);
    await this.send(bytes);
    const reply = await this.response();
    if (reply.type !== expected)
      throw Error(`Expected ${expected}, received ${reply.type}`);
    return reply;
  }
  async command(text, expected = 'OKAY') {
    const reply = await this.query(text, expected);
    if (text === 'getvar:max-download-size') {
      const limits = [...reply.info, reply.value]
        .map(
          (line) =>
            /^\s*(?:\(bootloader\)\s*)?(?:max-download-size\s*[:=]\s*)?(0x[\da-f]+|\d+)\s*$/i.exec(
              line,
            )?.[1],
        )
        .filter(Boolean)
        .map(Number);
      if (limits.length) {
        const limit = Math.min(...limits);
        if (!Number.isSafeInteger(limit) || limit < 1)
          throw Error('Invalid device download limit');
        return String(limit);
      }
    }
    return reply.value;
  }
  async download(file) {
    if (!file.size || file.size > 0xffffffff)
      throw Error('Invalid fastboot download length');
    const size = file.size.toString(16).padStart(8, '0');
    const accepted = await this.command(`download:${size}`, 'DATA');
    if (!/^[\da-f]{8}$/i.test(accepted) || parseInt(accepted, 16) !== file.size)
      throw Error('Device accepted a different download size');
    const chunkSize = 1048576;
    const totalChunks = Math.ceil(file.size / chunkSize);
    const started = Date.now();
    this.debug(
      `download(): sending ${file.size}B in ${totalChunks} chunks (chunkSize=${chunkSize}B)`,
    );
    let chunkIndex = 0;
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      chunkIndex++;
      const buf = await file.slice(offset, offset + chunkSize).arrayBuffer();
      if (chunkIndex === 1 || chunkIndex === totalChunks) {
        this.debug(
          `download(): chunk ${chunkIndex}/${totalChunks} offset=${offset} len=${buf.byteLength}`,
        );
      }
      await this.send(buf);
    }
    this.debug(
      `download(): all ${file.size}B sent in ${Date.now() - started}ms, awaiting OKAY`,
    );
    if ((await this.response()).type !== 'OKAY')
      throw Error('Device did not accept the download');
  }
  async execute(argv, files, compress) {
    const [program, action, ...args] = argv;
    if (program !== 'fastboot')
      throw Error(`Unsupported device command: ${program}`);
    this.trace(argv.join(' '));
    let chunk = 0;
    try {
      await this.ready();
      this.acceptSelection = false;
      this.changed();
      if (this.confirmedDevice && this.device !== this.confirmedDevice) {
        const candidate = this.device;
        if (
          !(await this.reconfirm(this.label)) ||
          this.device !== candidate ||
          !candidate?.opened
        )
          throw Error('Reconnected device was not confirmed; flashing stopped');
        this.signal.throwIfAborted();
        this.confirmedDevice = candidate;
      }
      if (action === 'getvar' && args.length === 1 && /^[\w.-]+$/.test(args[0])) {
        const reply = await this.query(`getvar:${args[0]}`);
        // Bootloaders report the value in an INFO line and leave the final
        // OKAY payload empty, so report both the way the fastboot CLI does.
        const lines = [...reply.info, `${args[0]}: ${reply.value}`];
        return { status: 0, output: `${lines.join('\n')}\n` };
      }
      if (['continue', 'reboot'].includes(action) && !args.length) {
        await this.command(action);
        const previous = this.device;
        this.device = null;
        this.inputPacketSize = null;
        this.limit = null;
        await previous?.close().catch(() => {});
        this.status('Waiting for next boot stage');
      } else if (
        action === 'oem' &&
        args.length === 1 &&
        args[0] === 'speed:super-speed'
      )
        await this.command('oem speed:super-speed');
      else if (action === 'stage' && args.length === 1 && files.has(args[0]))
        await this.download(files.get(args[0]));
      else if (
        action === 'flash' &&
        args.length === 2 &&
        /^[\w.-]+$/.test(args[0]) &&
        files.has(args[1])
      ) {
        if (!this.limit) {
          let value;
          try {
            value = await this.command('getvar:max-download-size');
          } catch (error) {
            if (!(error instanceof RemoteFailure)) throw error;
          }
          const limit =
            value && /^(?:0x[\da-f]+|\d+)$/i.test(value) ? Number(value) : 0;
          this.limit =
            limit > 0 ? Math.min(limit, 0xffffffff) : 16 * 1024 * 1024;
          this.reportedLimit = limit > 0;
          this.trace(
            `max-download-size=${this.limit} B (${this.reportedLimit ? 'device' : 'fallback'})`,
          );
        }
        const file = files.get(args[1]);
        if (file.size > this.limit && !this.reportedLimit)
          throw Error(
            `Cannot split ${args[1]} without a device-reported download limit`,
          );
        const skipReason = await gzipSkipReason(this, file, compress);
        this.trace(
          `${args[0]}: image=${args[1]} (${file.size} B), gzip=${skipReason ? `off (${skipReason})` : 'on'}`,
        );
        const payloads = skipReason
          ? flashPayloads(file, this.limit)
          : gzipPayloads(file, this.limit, compress);
        let completed = 0;
        for await (const payload of payloads) {
          chunk = completed + 1;
          this.trace(`${args[0]}: chunk ${chunk}, payload=${payload.size} B`);
          await this.download(payload);
          await this.command(`flash:${args[0]}`);
          completed = chunk;
          chunk = 0;
        }
      } else
        throw Error(
          `Unsupported fastboot operation or missing image: ${argv.join(' ')}`,
        );
      return { status: 0, output: '' };
    } catch (error) {
      this.trace(
        `ERROR ${argv.join(' ')}${chunk ? ` (chunk ${chunk})` : ''}: ${error.message}`,
      );
      if (!(error instanceof RemoteFailure)) throw error;
      const output = `FAILED (remote: '${error.message}')`;
      this.log(output);
      return { status: 1, output };
    }
  }
  async dispose() {
    navigator.usb?.removeEventListener('disconnect', this.disconnect);
    await this.device?.close().catch(() => {});
    this.device = null;
    this.inputPacketSize = null;
  }
}
