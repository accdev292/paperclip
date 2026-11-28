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
- `E2B_API_KEY` remains an optional host-level fallback when an environment omits the key.

## Lease teardown

Paperclip treats a cancelled remote run as stopped only when the provider confirms it, so every teardown hook returns a receipt or throws:

- Releasing an ephemeral lease (`reuseLease: false`) and destroying any lease kill the sandbox by ID (`Sandbox.kill`). Killed, or already gone at E2B, returns `{ providerLeaseId, state: "destroyed" }`.
- Releasing a reusable lease (`reuseLease: true`) pauses it in filesystem mode and returns `state: "stopped"`. A filesystem pause drops memory, so the run's processes end and only its files are kept; the next run resumes the sandbox with a cold boot. A pause that fails falls back to a kill. A sandbox E2B no longer has returns `state: "destroyed"`.
- A release with `resourceDisposition: "stop_and_retain"`, and `onEnvironmentStopLease`, only pause in filesystem mode. They never kill, and a sandbox that is gone throws.
- Any other answer from E2B (authentication, rate limit, network) throws. The host then keeps the lease in `pending_cleanup` and its cleanup retry calls destroy again.
- `onEnvironmentInspectLease` reads the sandbox with `Sandbox.getInfo` and never starts or stops it: `running` is `active`, `paused` is `stopped` and not found is `destroyed`. It answers `unknown` when the environment has no API key of its own, because the `E2B_API_KEY` fallback may belong to another account. Other errors throw.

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

## Package layout

- `src/manifest.ts` declares the sandbox-provider driver metadata
- `src/plugin.ts` implements the environment lifecycle hooks
- `paperclipPlugin.manifest` and `paperclipPlugin.worker` point the host at the built plugin entrypoints in `dist/`
