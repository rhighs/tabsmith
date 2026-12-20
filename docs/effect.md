# Effect assessment

Short answer: yes, Effect helps around failover retries and resource cleanup, without needing a full rewrite.

## Status

First slice landed:

- `createBrowserChannel` returns an `Effect`.
- `BrowserChannel` methods (`status`, `pair`, `request`, `stop`) return `Effect`.
- `ChannelError` is a tagged error.
- `asPromiseChannel` is the one adapter used by the CLI and tests.

The owner/proxy internals and the bridge request lifecycle are still promise-based. The next slice is the bridge.

## Where it would help

- **Owner/proxy failover in `channel.ts`.** Retries, relocation budgets, and timeout handling are hand-rolled with promises and an `OwnerUnreachable` sentinel. `Effect.retry`, `Effect.timeout`, and typed tagged errors would make the branches explicit and testable.
- **Request lifecycle in `bridge.ts`.** The pending request map, per-request timers, socket replacement, and teardown could become `Deferred`/`Queue` values under a `Scope`. Cleanup would be structural instead of a set of `finally` paths.
- **Socket and heartbeat lifetime.** A `Scope` would own the server, heartbeat, and extension socket, so stop and failure cleanup share one path.
- **Typed errors.** Callers would stop matching on message strings and start matching on error tags.
- **Storage and config schemas.** Effect Schema can decode the token store and owner record without pulling in another schema library.

## Where it would not help

- **WebSocket callbacks.** `Bun.serve` delivers events through callbacks. Effect needs an adapter from those callbacks into queues or deferreds, which adds code before it removes any.
- **Tool handlers.** They are thin request/response wrappers. Wrapping them in Effect would add ceremony without changing behaviour.
- **Tests.** The current tests already exercise the real bridge, channel, and Chrome extension. Effect would change their shape, not their coverage.

## Recommendation

Do a targeted migration, not a rewrite:

1. Move `src/channel.ts` to Effect first. It has the clearest expected failures and retry logic.
2. Move the pending-request lifecycle in `src/bridge.ts` under a `Scope`.
3. Keep `src/runtime.ts` as the only Effect runner at the edge.
4. Leave the command wrappers and CLI as promises.

The debt is recorded in `AGENTS.md` and `docs/guidelines.md` as `GEN-TS-002`.
