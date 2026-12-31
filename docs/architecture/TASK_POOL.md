# Optimization Task Pool (Next core)

Status legend: `todo` / `in-progress` / `done` / `pending-decision` / `blocked`.

| ID | Priority | Status | Task | Notes / acceptance |
|---|---|---|---|---|
| N-01 | P0 | todo | CI + test harness unification | Add `npm scripts` (`typecheck`, `test`), `.github/workflows/ci.yml` (Node 24, npm ci, tsc, test, TMPDIR), migrate 5 vitest `tests/*.test.ts` to `tests/*.test.cjs` node:test (cover Classic equivalents + Next-only `panelMenuButton`, `savedMessages`), delete `vitest.config.ts`, drop `vitest` dep (lockfile update), remove `package-lock.json` from `.gitignore` |
| N-02 | P0 | todo | Port `asyncHelpers` union + `htmlEscape.codeTag` + canonical `errors.ts` with `errorHelpers.ts` re-export | keep `@utils/errorHelpers` public API for 95 plugins; unified `getErrorMessage` contract + tests (`errors`, `html-escape`, `async-helpers`) |
| N-03 | P0 | todo | Port `startupHooks.ts` + wire `update.ts` registration in `runtimeManager`/`index.ts` | kills lazy cycle `runtimeManager ↔ plugin/*` and utils→plugin edge; `tests/startup-hooks.test.cjs` |
| N-04 | P0 | todo | Port `accessListDb`/`accessListCommands`; slim `sudoDB`/`sureDB`/`sudo.ts`/`sure.ts` | preserve Next exported types (`ChatRecord`/`UserRecord`/`MsgRecord`) & behavior; `tests/access-list.test.cjs` |
| N-05 | P1 | todo | Port alias cache (`getCachedAliasMap`/`invalidateAliasCache`) + pluginManager integration | `tests/alias-cache.test.cjs` |
| N-06 | P1 | todo | Extract `utils/tpm/{types,urls,sourceConfig,remoteIndex,localDb}`; migrate `plugin/tpm.ts` + `panel/tpmService.ts`; unify official catalog URL (`TeleBox-Next-Plugins`) | `tests/tpm-core.test.cjs`; keep TPM command output/API identical |
| N-07 | P1 | todo | Panel cycle break: `panelRuntime.ts` orchestrator + `controller.ts` re-export shim + `httpServer` lazy require; port panel structure test | removes panel lazy SCC; keep panel provider behavior |
| N-08 | P1 | todo | Split `versionSwitchPaths.ts` into `versionSwitch/{paths,layout,install,repo,process}` behind barrel | preserve Next-only exports/behaviors (nested layout, session conversion); port `version-switch-*` tests + no-cycles rules |
| N-09 | P1 | todo | Dependency & tsconfig alignment | declare direct deps (`@mtcute/html-parser`, `@mtcute/core`, `long` if kept), remove dead `@mtcute/html-parser` path alias, target/lib es2022, audit/prune unused deps (never break plugin runtime guarantees), `npm install --package-lock-only --ignore-scripts` + `npm ci` check |
| N-10 | P1 | todo | Break `channelGapBreaker ↔ logger` cycle | channelGapBreaker logs via console (Classic parity); add guard forbidding reverse import; tests pin classification behavior |
| N-11 | P1 | todo | Port `@utils/prefixes` canonical split (from Classic C-02) | compat re-export in pluginManager |
| N-12 | P1 | todo | Port `no-cycles.test.cjs` + `architecture.test.cjs` (global static cycles zero, utils↛plugin, foundation layers, logger rule) | start strict (Next currently clean statically); guards fail on injected violations |
| N-13 | P2 | todo | Port remaining shared tests (`command-parse`, `atomic-write`, `agent-format`, `telegram-formatter`, `private-helpers`, etc.) where behavior shared | align with Classic test suite |
| N-14 | P2 | todo | `update.ts` shared `normalizeGithubUrl` + `agentFormat.ts` port | preserve Next GitHub channel/poll behaviors (`ensureGithubUpdateChannelOpen`, `flushPendingStatusDeletes`) |
| N-15 | P2 | todo | Audit `getLoadedPlugins`/`listLoadedPlugins` exports + `pluginManager` typo/content alignment with Classic | keep if used; add tests where useful |
| N-16 | P3 | todo | Cleanup stale artifacts: `MIGRATION_STATUS.md`, `docs/plans/*`, `scripts/reload-repro.cjs`, stale `upstream` remote | pending-confirm for deleting old docs (record, don't delete blindly) |
| N-17 | P3 | todo | Fix `src/plugin/exec.ts` `msg: any` + invalid `parseMode: "markdown"` on mtcute edits | convert to html/plain text, type `MessageContext`; behavior message text preserved |

## Pending product decisions (recorded, do not execute)

- Merge/deploy branches to `main` (upstream users auto-update from `main`).
- Delete old docs/plans artifacts (N-16). 
- Old-core plugin compat scope shared with plugin repos (see plugin docs).
