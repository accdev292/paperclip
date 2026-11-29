# `@paperclipai/plugin-e2b`

Published E2B sandbox provider plugin for Paperclip.

This package lives in the Paperclip monorepo, but it is intentionally excluded from the root `pnpm` workspace and shaped to publish and install like a standalone npm package. That means operators can install it from the Plugins page by package name, and the host will fetch its transitive dependencies at install time without adding lockfile churn to the Paperclip repo.

## Install

From a Paperclip instance, install:

```text
@paperclipai/plugin-e2b
```

The host plugin installer runs `npm install` into the managed plugin directory, so package dependencies such as `e2b` are pulled in during installation.

## Configuration

Configure E2B from `Instance Settings -> Environments`, not from the plugin's plugin page.

- Put the E2B API key on the sandbox environment itself.
- When you save an environment, Paperclip stores pasted API keys as company secrets.
- `E2B_API_KEY` is an optional host-level fallback when an environment omits the key, but the host passes it to the plugin worker only for `@paperclipai/plugin-e2b` installed from npm or from a bundled plugin folder (`buildPluginWorkerEnv`, `server/src/services/plugin-loader.ts`). A build of this package installed from any other local path never sees it: every environment needs its own key, and one without it fails with "This E2B environment has no API key".

## Command results

`onEnvironmentExecute` runs a command with `sandbox.commands.run` and returns its exit code and output. A command that exceeds its `timeoutMs` returns `timedOut: true` with the output that arrived. E2B can also end the command's stream while the sandbox and the command keep running: its proxy answers `the connection to sandbox … ended before the stream completed`, and the SDK raises `SandboxUnreachableError`, a subclass of `TimeoutError`. That case returns `streamLost: { message }` with E2B's full message, so the host can tell it from a timeout; the other fields stay as before (`timedOut: true`), so an older host handles it as it did.

## Lease teardown

Paperclip treats a cancelled remote run as stopped only when the provider confirms it, so every teardown hook returns a receipt or throws:

- Releasing an ephemeral lease (`reuseLease: false`) and destroying any lease kill the sandbox by ID (`Sandbox.kill`). Killed, or already gone at E2B, returns `{ providerLeaseId, state: "destroyed" }`.
- E2B answers "not found" for a sandbox of another account too, so "already gone" counts only when it comes from the key that created the sandbox. Acquire and resume record a fingerprint of that key in the lease metadata (`apiKeyFingerprint`, the first 16 hex digits of its SHA-256, which cannot be turned back into the key). When the current key does not match it, teardown throws instead of returning a receipt; once the original key is back, the cleanup retry settles the lease. A lease recorded before the fingerprint existed counts "not found" only with the environment's own key, never with the `E2B_API_KEY` fallback. A kill that finds the sandbox needs no fingerprint: the key reached it.
- Releasing a reusable lease (`reuseLease: true`) pauses it in filesystem mode and returns `state: "stopped"`. A filesystem pause drops memory, so the run's processes end and only its files are kept; the next run resumes the sandbox with a cold boot. A pause that fails falls back to a kill. A sandbox E2B no longer has returns `state: "destroyed"`, under the same key rule.
- The SDK's `Sandbox.pause` returns `false` for any 409, and E2B's 409 is a generic Conflict. A `false` therefore counts as `stopped` only when `Sandbox.getInfo` then reports the sandbox `paused`; otherwise the pause throws (and a reusable release falls back to a kill).
- A release with `resourceDisposition: "stop_and_retain"`, and `onEnvironmentStopLease`, only pause in filesystem mode. They never kill, and a sandbox that is gone throws.
- Any other answer from E2B (authentication, rate limit, network) throws. The host then keeps the lease in `pending_cleanup` and its cleanup retry calls destroy again.
- `onEnvironmentInspectLease` reads the sandbox with `Sandbox.getInfo` and never starts or stops it: `running` is `active`, `paused` is `stopped` and not found is `destroyed`, under the same key rule; a not-found it cannot trust is `unknown`. It answers `unknown` without asking E2B when the environment has no API key of its own and the lease has no fingerprint. Other errors throw.

Teardown uses E2B's static calls, which address the sandbox by ID. `Sandbox.connect` would first resume a paused sandbox.

## Local development

```bash
cd packages/plugins/sandbox-providers/e2b
pnpm install --ignore-workspace --no-lockfile
pnpm build
pnpm test
pnpm typecheck
```

These commands assume the repo root has already been installed once so the local `@paperclipai/plugin-sdk` workspace package is available to the compiler during development.

`src/plugin.test.ts` calls the hooks directly. `src/worker-rpc.test.ts` drives them through the SDK's worker RPC host over in-memory streams, the way the host reaches them: the methods `initialize` announces, and receipts and errors as RPC results.

## Package layout

- `src/manifest.ts` declares the sandbox-provider driver metadata
- `src/plugin.ts` implements the environment lifecycle hooks
- `paperclipPlugin.manifest` and `paperclipPlugin.worker` point the host at the built plugin entrypoints in `dist/`
