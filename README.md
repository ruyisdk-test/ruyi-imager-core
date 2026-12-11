# Ruyi Imager Core

The shared WebAssembly runtime and host-independent device logic for RuyiSDK device provisioning. This repository contains no application UI and no native display or disk-writer host.

## Device modules

`device/` holds the ES modules every host imports directly:

- `fastboot.js`: the `FastbootSession` fastboot protocol over a WebUSB-shaped `navigator.usb`.
- `sparse.js`: Android sparse image resplitting within a device download limit.
- `spacemit.js`: Bianbu GPT gzip rules and aligned gzip payload generation.
- `runtime.js`: the `ProvisionRuntime` client for `device-worker.js`.

`FastbootSession` only needs `navigator.usb` to expose `requestDevice`, `getDevices`, `addEventListener` and `removeEventListener`, and each device to implement `open`, `close`, `claimInterface`, `transferIn` and `transferOut`. A native host can satisfy this shape with its own USB bridge.

`ProvisionRuntime` takes `{ base, api, log, signal, trace }`, where `base` locates `device-worker.js` and `device-runtime/`, and `api` is the packages-index API base URL. The site passes `api` as `${base}data/api/api_packages_index/`, and a bundled host passes the directory holding its catalog.

## Contract

The runtime is loaded by `device-worker.js`. A task message contains:

- `id`: caller-selected task identifier.
- `job.kind`: `warmup`, `gzip`, `hash`, `extract`, `preview`, `flash`, or `message`.
- `runtimeURL`: base URL ending in `/device-runtime/`.
- `api`: packages-index API base URL.
- `reportProgress`: whether extraction progress should be posted.

For `job.kind = "message"`, pass the TOML catalog contents in `job.text`, the message key in `job.id`, and the requested language in `job.locale`. The worker returns the matching translation in `result`, falling back to `en_US`. If the message table exists but neither language is present, `result` is `null`. Invalid TOML or a missing message table produces an `error` reply.

The worker posts messages with one of:

- `result`: the task succeeded.
- `error`: the task failed.
- `percent`: extraction progress from 0 through 100.
- `log` and `level`: plugin diagnostics.
- `request`: a host command request awaiting a matching reply.

The Go runtime calls these host callbacks where applicable: `progress`, `source`, `asset`, `log`, `command`, `open`, `write`, and `close`. Keep these names and message shapes compatible when changing the runtime.

## Build

Requires Node.js 22 or later and Go 1.25 or later.

```bash
npm test
node scripts/build-runtime.mjs --static ../consumer/static
```

The build writes:

```text
static/device-worker.js
static/device-runtime/device.wasm
static/device-runtime/wasm_exec.js
```

Use `--messages <messages.toml>` to also copy a consumer-provided messages file into `static/device-runtime/`.

Generated files are not committed. Each consumer includes this repository as a submodule and writes the runtime into its own `static` directory.
