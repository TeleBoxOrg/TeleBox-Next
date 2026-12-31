# Governance Progress Log — Next core

Baseline commit: `b6a994e` (main, 2026-12-31).

## Round 0 — Baseline & architecture docs (2026-12-31)
- Metrics: 100 src files / 34,058 lines; 21 builtin plugins; 97 graph nodes / 295 static edges; static SCC 0; lazy SCC 3; utils→plugin lazy 1; tsc 0 errors (1.3s clean; 8.6s with 127 plugins); 41 node:test tests pass; 5 vitest tests dead (vite missing); no CI.
- Audited against Classic (`5858a54`) and both plugin repos; plugin baseline typecheck: 127 plugins → 0 errors against this core.
- Added `docs/architecture/{README,DECISIONS,TASK_POOL,PROGRESS}.md`.

## Round 1 — Architecture entropy reduction (governance campaign)
- Branch `refactor/arch-governance` pushed to origin; PR: https://github.com/TeleBoxOrg/TeleBox-Next/pull/15
- Commits: docs architecture map/ADRs/task pool; `chore(ci)` unified `node:test` harness + `typecheck`/`test` scripts + CI workflow + tracked lockfile; `refactor(utils)` converged `asyncHelpers`/`htmlEscape`/`errors`/`errorHelpers` with Classic; `refactor(runtime)` startup-hooks registry killing the `runtimeManager ↔ plugin/*` lazy cycle; `refactor(access)` shared AccessListDB storage; `perf(pluginManager)` alias-map cache; `refactor(tpm)` shared TPM core modules (byte-identical tpmService to Classic); `refactor(prefixes)`; `refactor(logger)` channelGapBreaker cycle break; `chore(deps)` declared `@mtcute/core`/`@mtcute/html-parser`/`long`, pruned 3 unused packages, tsconfig es2022 + dead path mapping removed; `refactor(panel)` panelRuntime/controller/httpServer cycle break + converged panelRuntime/pathHelpers/cloudflareTunnel/builtinProviders with Classic; `test(architecture)` ported enforceable guards.
- Metrics: tsc 0, 154 unit tests pass (incl. new guard/port tests), `tsc` ~3s, `npm test` ~8s. Lazy SCCs down from 3 to 1 (documented panel cycle-breaker, identical to Classic); 0 `src/utils → src/plugin` edges.
