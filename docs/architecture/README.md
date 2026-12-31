# TeleBox Next — Architecture Map

Last updated: 2026-12-31 · Branch: `refactor/arch-governance` (governance campaign)
This file is the canonical architecture reference for this repository. Keep it accurate when structure or contracts change.

## System shape

- Product: TeleBox Next — Telegram userbot framework (mtcute edition).
- Entry points: `src/index.ts` (runtime: client → runtimeManager → pluginManager), `src/plugin/tpm.ts` (CLI, `npm run tpm`), `scripts/run-tsx.cjs` (TS loader used by scripts/PM2), `scripts/precompile-plugins.cjs` (plugins → `.plugin-cache`).
- User plugins: flat `<cwd>/plugins/*.ts` (runtime copies, TPM-managed); built-in system plugins: `src/plugin/*.ts` (21 files).
- Panel web app: `src/utils/panel/` + static SPA `src/utils/panel/webapp/{index.html,app.js,styles.css}`.

## Module map & dependency direction

```
src/index.ts
  └─ runtimeManager.ts ──┬─ loginManager.ts / conversation.ts / channelGapBreaker.ts
                         ├─ pluginManager.ts ── pluginBase.ts / aliasDB.ts / cronManager.ts
                         ├─ runtimeAccess.ts (late-bound accessors, breaks manager cycles)
                         └─ generationContext.ts (generation-based hot-reload lifecycle)

Foundation (platform-neutral): errors, asyncHelpers, htmlEscape, atomicWrite, startupHooks,
  lowdbStore (+lowdbNodeCompat), pathHelpers, prefixes (canonical, planned), generationContext,
  runtimeAccess, cronManager, teleboxInfoHelper, authGuards

Feature domains under src/utils/:
  panel/*        panel subsystem (httpServer, settingsRegistry, builtinProviders, aiPanelProviders,
                 tpmService, helpService, botService, auth, configStore, cloudflareTunnel, menuButton,
                 controller.ts shim → panelRuntime.ts orchestrator; index.ts barrel)
  tpm/*          TPM domain core shared by plugin/tpm.ts + panel/tpmService.ts
  versionSwitch* edition switch core (versionSwitch/{paths,layout,install,repo,process} behind
                 versionSwitchPaths.ts barrel; versionSwitchCore/State/Fs/Login/Progress/Controller)
  agent*         6-module agent subsystem (types/provider/tools/store/loop/plugin + agentCore barrel)
  leech/*        leech service (leechDB, leechService, messageSerializer, targetResolver, dateRange, ...)
  accessListDb.ts + accessListCommands.ts   shared sudo/sure storage + handlers
  logger.ts      canonical logging pipeline (installs global console interception; persists config)
  channelGapBreaker.ts  per-channel PTS failure circuit breaker (uses console only; no logger import)

src/plugin/*   built-in system plugins (21): agent alias bf debug exec help kitt leech loglevel memory
               panel ping prefix re reload sendLog sudo sure switch tpm update
src/hook/      mtcute patch layer
```

Dependency rules:

- `src/utils/**` → `src/plugin/**`: forbidden (0 edges at baseline in Classic).
- No top-level static import cycles in `src/**`.
- `logger.ts` → `channelGapBreaker.ts` is allowed; `channelGapBreaker.ts` → `logger.ts` is forbidden.
- `pluginManager.ts` re-exports `getPrefixes` for external plugin compatibility; the canonical implementation belongs in `@utils/prefixes` (core callers import from there).
- Do not split the built-in system plugins `tpm` / `status`-related (`reload`, `update`) — extract shared utils instead (recorded product constraint).

## Next edition notes

- Platform: `@mtcute/node`, `@mtcute/dispatcher`, `@mtcute/core`, `@mtcute/html-parser` (0.32.4 line). Messages are `MessageContext`; HTML via `thtml`/`html`; parseMode strings are not an mtcute concept.
- **Dependency contract defects**: `@mtcute/core` (53 plugins + src imports) and `@mtcute/html-parser` (105 plugins import `thtml`) are imported directly but NOT declared in `package.json` (resolved only via hoisted transitive deps). `tsconfig.json` has a dead path mapping `"@mtcute/html-parser": ["./src/utils/html"]` that falls back to node_modules. `long` used by 5 plugins (transitive via mtcute, undeclared). Fix in N-09.
- **Not yet synced with Classic's 2026-12-31 architecture refactor**: no `startupHooks`, no `accessList*` split, no `aliasDB` cache, no `utils/tpm/*`, no `versionSwitch/*` modules (monolith `versionSwitchPaths.ts` 1115 lines), no `panelRuntime` cycle breaker (`controller.ts` 173 lines), no `agentFormat`, no `no-cycles` tests, no CI workflow, no `typecheck`/`test` npm scripts.
- Test harness: `scripts/*.test.cjs` (4 files, 41 tests, node:test via `run-tsx`) works; `tests/*.test.ts` (5 vitest files) are **dead** — `vitest` declared but `vite` missing so `vitest run` fails at startup, and no script runs them. `vitest.config.ts` is dead config. Unify on node:test (N-01).
- `package-lock.json` is tracked but also listed in `.gitignore` (tracked files ignore .gitignore) — keep tracked, remove from ignore during N-01 cleanup.
- Static graph: 97 src nodes / 295 static edges; static SCC 0; lazy-only SCCs = 3:
  1. `runtimeManager` ↔ `plugin/{memory,reload,tpm,update}` (via lazy `require("./plugin/update")` in runtimeManager — `src/utils → src/plugin` violation; Classic fixed with `registerStartupHook`),
  2. `channelGapBreaker` ↔ `logger` (channelGapBreaker lazy-requires logger; Classic uses console only),
  3. panel: `builtinProviders` / `controller` / `httpServer` (Classic split `panelRuntime.ts` + lazy boundary).
- Stale artifacts: `MIGRATION_STATUS.md` (July, mode 600), `docs/plans/*` (June plans), `scripts/reload-repro.cjs`, stale `upstream` remote (`/root/telebox/.git`, nonexistent), root-level ignored runtime files in live checkout (`session.db` etc — never commit).
- `package.json`: Next declares many extras vs Classic (`@vitalets/google-translate-api`, `emoji-db`, `http-proxy-agent`, `jimp`, `lru-cache`, `node-schedule`, `runes`, `smartcrop-sharp`, `socks-proxy-agent`, `vitest`) — audit actual usage before pruning; keep anything plugins may rely on or document its status. `tsx` is in `dependencies` here (Classic devDependencies), `target/lib` still es2020.
- `pluginManager.ts` exports `getLoadedPlugins`, `listLoadedPlugins` (Next-only) — verify callers before removing; `channelGapBreaker.ts` has Next-only `cleanupStaleChannels` / `isChannelCircuitBrokenSync`; `versionSwitch*` has Next-only nested layout/session conversion exports — preserve behaviors when porting shared splits.


## Cross-edition shared surface policy

Classic (`TeleBox`) and Next (`TeleBox-Next`) are separate products; mtcute code must never enter Classic and teleproto code must never enter Next. Platform-neutral utilities stay converged and are the intended sync surface. At the governance baseline:

- 91 `src` files are common by path; 20 byte-identical; 71 differ (mostly platform APIs). 16 common files expose different export sets.
- Planned convergence (tracked in TASK_POOL): `asyncHelpers`, `htmlEscape`, `errors`/`errorHelpers`, `startupHooks`, `accessList*`, `aliasDB` cache, `tpm/*`, `versionSwitch/*`, `panelRuntime` cycle breaker, `no-cycles` tests, CI/test harness.

Rule: when fixing/refactoring a shared platform-neutral module, diff both editions and land the change in both (as separate commits per repo). Keep platform deltas explicit and documented instead of accidental drift.


## State ownership map

| State | Location | Owner (single writer) | Notes |
|---|---|---|---|
| Runtime config | `<cwd>/config.json` | `src/utils/apiConfig.ts` / runtime | gitignored; edition-specific keys |
| Auto-update + autofix state | `~/.telebox/auto_update.json`, `~/.telebox/autofix.json` | `src/plugin/update.ts` | auto-update disabled when file absent |
| Per-plugin data / caches | `<cwd>/assets/<plugin>/...` | owning plugin via `createDirectoryInAssets()` (`@utils/pathHelpers`) | small mutable state via `openStore` (`*.jsonl`), whole-state caches as atomic JSON when documented (e.g. fbi) |
| Logger config | `assets/logger/config.json` | `src/utils/logger.ts` | log level; DB opened through `openStore` |
| Panel config | `assets/panel/config.json` | `src/utils/panel/configStore.ts` | via `openStore` |
| User plugins (runtime copies) | `<cwd>/plugins/*.ts` | TPM (`src/plugin/tpm.ts`) | flat single-file layout, gitignored; runtime loader only reads top-level `*.ts` |
| Precompiled plugin cache | `<cwd>/.plugin-cache/plugins/*.js` | `scripts/precompile-plugins.cjs` | gitignored build cache |
| Temp / backups | `<cwd>/temp/` | TPM backup helpers / leech | gitignored |
| Edition switch state | `~/.telebox-switch/{paths,state}.json`, `sessions/`, `plugin-repos/`, backups | `src/utils/versionSwitch*` | shared across editions; paths.json maps editions to repo roots |
| Logs | PM2 stdout/stderr + console interception | `src/utils/logger.ts` + PM2 | journald volatile — pull logs promptly |


## Enforced invariants & verification

| Gate | Command | Scope |
|---|---|---|
| Typecheck | `npm run typecheck` (`tsc --noEmit`, TypeScript 7 native, ~1–2 s) | `src/**/*` + `plugins/**/*` |
| Unit / architecture tests | `npm test` (`node scripts/run-tsx.cjs --test scripts/*.test.cjs tests/*.test.cjs`) | node:test harness, no network |
| CI | `.github/workflows/ci.yml` | `npm ci`, `tsc --noEmit`, `npm test` (TMPDIR set) on `main` push + PRs |
| Static cycle guard | `tests/no-cycles.test.cjs` | zero static SCCs + panel/versionSwitch dependency direction (see module map) |
| Smoke import | `node scripts/run-tsx.cjs ./scripts/smoke-import-all.cjs` | opt-in manual sweep |

Rules that must stay machine-checked (expand the guard tests as batches land):

1. `src/utils/**` never imports `src/plugin/**` (neither statically nor via lazy `require`).
2. `src/**` has zero top-level static import cycles; any intentional lazy boundary is explicit and covered by a test.
3. Foundation modules (`errors`, `asyncHelpers`, `htmlEscape`, `atomicWrite`, `startupHooks`, `lowdbStore`, `pathHelpers`, `prefixes`) must not import runtime/manager/plugin modules.
4. `logger.ts` may depend on `channelGapBreaker.ts`; the reverse import is forbidden (logging stays the outer edge).
5. Core code imports `getPrefixes` from `@utils/prefixes`; `pluginManager` keeps a re-export for external plugins (frozen public API).
6. Plugins resolved from `plugins/*.ts` are single-file, platform-edition code (see plugin repos).


## Plugin runtime contract (hard external contract)

Plugins live in a separate repository (`TeleBoxOrg/TeleBox-Plugins` / `TeleBox-Next-Plugins`) and are installed by TPM from `plugins.json` entries: one raw `.ts` URL per plugin, written to `<cwd>/plugins/<name>.ts`. The runtime loader (`pluginManager.setPlugins`) reads only top-level `*.ts` files and expects a default export that is a `Plugin` instance (`isValidPlugin`).

Consequences that constrain every core change:

- A plugin is a **single self-contained `.ts` file**; no sibling-module imports.
- Plugin code shipped via `plugins.json` must load on older core releases (TPM auto-updates plugins on startup). Only `@utils/*` modules that have existed in released cores are part of the frozen plugin-utils contract; adding a new `@utils/*` module import in many plugins is a breaking change for old cores.
- `pluginManager` loads `<cwd>/plugins/*.ts` first and `src/plugin/*.ts` second, so built-in plugins win command collisions. A catalog plugin must never reuse a built-in plugin name.
- External npm dependencies used by plugins are installed at runtime through `@utils/npm_install` (never added to core `package.json` for a plugin's sake); core `package.json` only guarantees its own direct runtime dependencies.
- Classic platform API: `teleproto` (`Api.Message`, `msg.message`, `parseMode: "html"`); Next platform API: `@mtcute/*` (`MessageContext`, `msg.text`, `thtml`/`html`). Cross-edition code is strictly forbidden.


## Duplicate implementations & tech inventory (audit baseline)

### Duplicate / divergent implementations in this repo

- `plugin/tpm.ts` (1746) + `utils/panel/tpmService.ts` (593): duplicated plugin-source/index/db logic that Classic already factored into `utils/tpm/*`.
- `sudoDB.ts`/`sureDB.ts`/`sudo.ts`/`sure.ts`: parallel access-list storage + handlers; Classic has canonical `accessListDb.ts`/`accessListCommands.ts`.
- `versionSwitchPaths.ts` (1115-line monolith) vs Classic's split modules behind a 49-line barrel.
- `aliasDB.ts` lacks the Classic mtime/write-version alias cache (`getCachedAliasMap`/`invalidateAliasCache`) — `pluginManager` opens sqlite per message.
- `panel/controller.ts` (173 lines) duplicates orchestration that Classic moved to `panelRuntime.ts`, still in lazy cycle with `httpServer`/`builtinProviders`.
- `runtimeManager.ts` lazy-requires `plugin/update.ts` for startup side effects (Classic: `startupHooks` registry).
- `update.ts` (1182) duplicates GitHub URL normalization/update helpers vs Classic's shared `normalizeGithubUrl` usage.
- `pluginBase.ts` uses `logger` + `safeJsonParse`; Classic uses console + JSON.parse (platform-neutral logic differs unnecessarily — align behavior carefully in shared-surface batch).
- `logger.ts` ↔ `channelGapBreaker.ts` lazy cycle.
- 5 vitest test files duplicating coverage that Classic holds in `.test.cjs` (node:test) form; 2 Next-only areas (`panelMenuButton`, `savedMessages`) must be ported to node:test before deleting vitest.


## Spec deviations / debt ledger

### Open deviations / debt

1. No CI workflow; no `typecheck` / `test` npm scripts; two competing test stacks (only one works).
2. Dead tsconfig path mapping + undeclared direct deps (`@mtcute/core`, `@mtcute/html-parser`, `long`).
3. Three lazy cycles + one `utils→plugin` lazy edge (see notes).
4. Missing Classic architectural refactor ports (N-02 … N-11).
5. `vitest`/`vite` dead dev dependency; unused deps audit pending.
6. Stale docs/artifacts listed above.
7. `plugins/` runtime folder in the live checkout has 2 stale plugin copies (`acron`, `autodelcmd`) vs plugin repo — runtime drift only; do not edit runtime copies.

### Verification baseline (this branch start)

- `tsc --noEmit` (clean worktree, src only): exit 0 (~1.3 s); with all 127 catalog plugins staged in `plugins/`: exit 0 (~8.6 s).
- `node scripts/run-tsx.cjs --test scripts/*.test.cjs`: 41 pass / 0 fail (~3.4 s).
- `vitest run`: fails to start (`Cannot find package 'vite'`).
- 127 catalog plugins typecheck against Next core with 0 errors when copied into `plugins/`.


## Tooling & tech stack

- Runtime: Node 24.x, TypeScript 7.0.2 (`tsc --noEmit`), `scripts/run-tsx.cjs` with esbuild-register (Classic) / custom esbuild hooks (Next), esbuild 0.28.
- Persistence: lowdb 8 wrapper `@utils/lowdbStore` (`openStore`), better-sqlite3 13, plain JSON for documented whole-state caches.
- Messaging: @mtcute/* 0.32.4 (MessageContext, thtml); telegraf 4.x for panel companion bot.
- Utilities: axios, dayjs, cron, cheerio, sharp, canvas, archiver, p-limit, js-yaml, opencc-js, modern-gif, ssh2, lodash, big-integer, @modelcontextprotocol/sdk, dotenv, tsconfig-paths.
- Tests: `node:test` via `scripts/run-tsx.cjs --test` (see invariant table). CI: `.github/workflows/ci.yml`.
