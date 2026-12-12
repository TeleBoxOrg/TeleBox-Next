import { open, type Db } from "lowdb";
import fs from "fs";
import path from "path";

/**
 * lowdb 8 store layer.
 *
 * lowdb 8 replaced the Store/JSONFile adapter API with `open()` + a JSONL
 * patch log: synchronous open, draft-based `update()`, a live read-only
 * `data` proxy, crash-safe line appends and compaction on close. This
 * module owns that engine and exposes the mutable `data` + `write()`
 * surface the rest of the codebase (core + 60 plugins) already speaks,
 * so the storage upgrade stays in one place.
 *
 * Legacy lowdb 7 `.json` files are migrated on first open: the parsed
 * snapshot becomes the first JSONL line, then the legacy file is removed
 * so a store has exactly one source of truth.
 *
 * One open per file per process (lowdb 8 enforces it). The registry lives
 * on globalThis so plugin hot-reload (require.cache invalidation) reuses
 * the live store instead of reopening a held file.
 */
export interface Store<T> {
  /** Mutable working state, lowdb 7 semantics. Persist with write(). */
  data: T;
  /** Appends the current state to the patch log. Resolves once written. */
  write(): Promise<void>;
  /** Native lowdb 8 draft mutation, for call sites written against 8. */
  update(fn: (draft: T) => void): void;
  /** Refreshes data from the engine (external compaction, tests). */
  read(): Promise<void>;
  /** Releases the file, compacting the log to a single snapshot line. */
  close(): void;
}

const REGISTRY = Symbol.for("telebox.lowdbStore.registry");

function registry(): Map<string, Store<any>> {
  const g = globalThis as any;
  if (!g[REGISTRY]) g[REGISTRY] = new Map<string, Store<any>>();
  return g[REGISTRY];
}

function jsonlPath(file: string): string {
  if (file === ":memory:") return file;
  if (file.endsWith(".jsonl")) return file;
  if (file.endsWith(".json")) return file.slice(0, -".json".length) + ".jsonl";
  return file + ".jsonl";
}

function migrateLegacy(jsonl: string): void {
  if (fs.existsSync(jsonl)) return;
  const legacy = jsonl.slice(0, -".jsonl".length) + ".json";
  if (!fs.existsSync(legacy)) return;
  const data = JSON.parse(fs.readFileSync(legacy, "utf8"));
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`lowdbStore: legacy store ${legacy} is not an object`);
  }
  const tmp = jsonl + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data) + "\n");
  fs.renameSync(tmp, jsonl);
  fs.unlinkSync(legacy);
}

function syncRoot(draft: any, next: any): void {
  for (const key of Object.keys(draft)) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) delete draft[key];
  }
  for (const key of Object.keys(next)) draft[key] = next[key];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

export async function openStore<T extends object>(file: string, init: T): Promise<Store<T>> {
  const target = jsonlPath(file);
  if (target !== ":memory:") {
    const cached = registry().get(target);
    if (cached) return cached as Store<T>;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    migrateLegacy(target);
  }
  const db = open(target, init as any) as Db<T>;
  const store: Store<T> = {
    data: clone(db.data) as T,
    async write() {
      db.update((draft) => syncRoot(draft, store.data));
    },
    update(fn) {
      db.update(fn);
      store.data = clone(db.data) as T;
    },
    async read() {
      store.data = clone(db.data) as T;
    },
    close() {
      db.close();
      if (target !== ":memory:") registry().delete(target);
    },
  };
  if (target !== ":memory:") registry().set(target, store);
  return store;
}