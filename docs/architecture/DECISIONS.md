# Architecture Decision Records — Next core

## ADR-0001: Architecture governance campaign baseline (2026-12-31, accepted)
- Same governance rules as Classic: isolated worktree branches, atomic verified commits, docs/task pool, no direct `main` pushes/merges/deploys.

## ADR-0002: Edition boundary & shared surface (accepted)
- Next is the mtcute edition. Platform-neutral modules converge with Classic (reference: Classic `5858a54` refactor); platform-specific mtcute code stays Next-only. Never copy teleproto code in.

## ADR-0003: Plugin distribution contract (accepted)
- Same contract as Classic; `@utils/errorHelpers` and `@utils/logger` are part of Next's frozen plugin-utils surface (95 / 113 plugin importers). `errorHelpers.ts` stays as a re-export facade after canonicalizing implementation in `errors.ts`. Never add new static `@utils/*` imports to distributed plugins unless the module exists in released cores.

## ADR-0004: Logging pipeline ownership (accepted)
- `logger.ts` is the logging pipeline (console interception identical to Classic); `channelGapBreaker` must not import logger. Replace its lazy logger calls with console logging to match Classic and remove the cycle.

## ADR-0005: Persistence policy (accepted)
- Same as Classic: `openStore` for small mutable state, atomic JSON for whole-state caches, sqlite for index caches; one writer per file; do not move plugins to lowdb8 store until old-core compatibility decision resolves.

## ADR-0006: Convergence target = Classic architecture refactor (accepted)
- Context: Classic's 2026-12-31 refactor (`5858a54`) established tested shapes (startupHooks, accessList*, alias cache, tpm core, versionSwitch split, panelRuntime, no-cycles tests, CI).
- Decision: port those platform-neutral shapes into Next batch by batch with equivalent tests; preserve Next-specific behavior where API differs; do not blindly copy files that contain teleproto APIs.
