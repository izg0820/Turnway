# Changelog

## 0.1.2 - 2026-12-22

- Room ids in YAML are read as written. Unquoted keys such as `007`, `1e3`, or `True` used to load
  as `7`, `1000`, and `true`. If your spec has such keys, the room ids change on upgrade: raise
  `generation`, or startup fails with `GENERATION_CONFLICT`.
- `maxBackoffMs` below `intervalMs` no longer makes the admission worker retry sooner than the
  normal interval after a failure.
- Calls with unregistered room ids no longer grow memory: room keys are not cached per id.
- Closing Turnway removes the listener it added to an injected Redis client. With `replicaAcks`
  on, `join`, `heartbeat`, `leave`, and admission fail with `STORAGE_FAILURE` after close, since
  a reconnect could no longer be detected.
- `turnway/standalone` types resolve under TypeScript's `node10` module resolution
  (`moduleResolution: "node"`, or `module: "commonjs"` on TypeScript 5).

## 0.1.1 - 2026-12-21

- The npm page now shows the repository README. No code changes.

## 0.1.0 - 2026-12-17

First release.

- FIFO queue with capacity-gated admission, waiting and session TTLs, and heartbeats
- Rooms declared in YAML, applied by `generation`
- `replicaAcks` to fail writes no replica acknowledged
- NestJS module and a framework-free entry point (`turnway/standalone`)
