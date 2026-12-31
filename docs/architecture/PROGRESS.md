# Governance Progress Log — Next core

Baseline commit: `b6a994e` (main, 2026-12-31).

## Round 0 — Baseline & architecture docs (2026-12-31)
- Metrics: 100 src files / 34,058 lines; 21 builtin plugins; 97 graph nodes / 295 static edges; static SCC 0; lazy SCC 3; utils→plugin lazy 1; tsc 0 errors (1.3s clean; 8.6s with 127 plugins); 41 node:test tests pass; 5 vitest tests dead (vite missing); no CI.
- Audited against Classic (`5858a54`) and both plugin repos; plugin baseline typecheck: 127 plugins → 0 errors against this core.
- Added `docs/architecture/{README,DECISIONS,TASK_POOL,PROGRESS}.md`.
