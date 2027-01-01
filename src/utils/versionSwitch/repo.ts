import fs from "fs";
import os from "os";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { DEFAULT_SWITCH_HOME } from "../versionSwitchState";
import {
  FLAT_DIR_NAMES,
  PEER_DIR_NAME,
  isRunnableRepo,
  isValidRepo,
  loadPathCache,
  readJsonSafe,
  resolveRuntimeHome,
  savePathCache,
} from "./paths";
import {
  cloneEdition,
  ensureNativeModulesCompatible,
  ensureNpmInstall,
} from "./install";
import { ensureNestedLayout } from "./layout";

const PLUGIN_REPOS_DIR = path.join(DEFAULT_SWITCH_HOME, "plugin-repos");

/**
 * Resolve absolute path to a TeleBox edition checkout under runtime home.
 */
export function resolveRepoRoot(
  version: TeleBoxVersion,
  options: { prepare?: boolean } = {},
): string {
  const envKey =
    version === "teleproto" ? "TELEBOX_TELEPROTO_ROOT" : "TELEBOX_MTCUTE_ROOT";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!isValidRepo(resolved, version)) {
      throw new Error(`${envKey}=${fromEnv} 不是有效的 ${version} 仓库`);
    }
    if (options.prepare) ensureNpmInstall(resolved, path.basename(resolved));
    savePathCache({ [version]: resolved });
    return resolved;
  }

  if (options.prepare) {
    return prepareEdition(version);
  }

  const layout = ensureNestedLayout({ prepareMissing: false });
  const root = layout.roots[version];
  // Source edition is usually the flat sibling or nested — must already exist
  if (isValidRepo(root, version)) return root;
  // Target may not exist yet — return expected path (controller prepares)
  if (layout.flat) {
    return path.join(layout.home, FLAT_DIR_NAMES[version][0]);
  }
  return path.join(layout.home, PEER_DIR_NAME[version]);
}

/**
 * Ensure a runnable target edition checkout:
 * 1. TELEBOX_<VER>_ROOT env override (validate, npm install only if not runnable)
 * 2. layout.roots[version] / cached paths.json[version] if valid repo already exists
 * 3. Only when no checkout exists anywhere, clone a new one (never deleting repos).
 */
export function prepareEdition(version: TeleBoxVersion): string {
  const envKey =
    version === "teleproto" ? "TELEBOX_TELEPROTO_ROOT" : "TELEBOX_MTCUTE_ROOT";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!isValidRepo(resolved, version)) {
      throw new Error(`${envKey}=${fromEnv} 不是有效的 ${version} 仓库`);
    }
    if (!isRunnableRepo(resolved, version)) {
      ensureNpmInstall(resolved, path.basename(resolved));
    } else {
      ensureNativeModulesCompatible(resolved, path.basename(resolved));
    }
    savePathCache({ [version]: resolved });
    return resolved;
  }

  const layout = ensureNestedLayout({ prepareMissing: false });
  const home = layout.home;
  const cache = loadPathCache();

  // Reuse an already-existing checkout (layout roots or cached paths) first.
  const existingCandidates = [layout.roots[version], cache[version]].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  const seen = new Set<string>();
  for (const candidate of existingCandidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!isValidRepo(resolved, version)) continue;
    if (!isRunnableRepo(resolved, version)) {
      ensureNpmInstall(resolved, path.basename(resolved));
    } else {
      ensureNativeModulesCompatible(resolved, path.basename(resolved));
    }
    if (!isRunnableRepo(resolved, version)) {
      throw new Error(`准备 ${version} 失败: ${resolved}`);
    }
    savePathCache({ [version]: resolved, runtimeHome: home });
    return resolved;
  }

  // No checkout anywhere — clone into a fresh target location.
  const isFlat = layout.flat;
  let dest: string;
  if (isFlat) {
    const other: TeleBoxVersion = version === "teleproto" ? "mtcute" : "teleproto";
    const otherRoot = layout.roots[other];
    const parent =
      otherRoot && isValidRepo(otherRoot, other)
        ? path.dirname(otherRoot)
        : home;
    dest = path.join(parent, FLAT_DIR_NAMES[version][0]);
  } else {
    dest = path.join(home, PEER_DIR_NAME[version]);
  }
  const destLabel = isFlat ? FLAT_DIR_NAMES[version][0] : PEER_DIR_NAME[version];

  console.log(`[versionSwitch] 准备 ${destLabel} → ${dest}`);
  cloneEdition(version, dest);
  ensureNpmInstall(dest, destLabel);
  if (!isRunnableRepo(dest, version)) {
    throw new Error(`准备 ${version} 失败: ${dest}`);
  }
  savePathCache({ [version]: dest, runtimeHome: home });
  return dest;
}

export function resolveRepoRoots(
  options: { prepareMissing?: boolean } = {},
): Record<TeleBoxVersion, string> {
  return ensureNestedLayout({
    prepareMissing: options.prepareMissing === true,
  }).roots;
}

function isPluginIndex(file: string): boolean {
  if (!file.endsWith("plugins.json") || !fs.existsSync(file)) return false;
  const raw = readJsonSafe(file);
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
}

export function resolvePluginIndexPath(version: TeleBoxVersion): string | null {
  const envKey =
    version === "teleproto"
      ? "TELEBOX_TELEPROTO_PLUGINS"
      : "TELEBOX_MTCUTE_PLUGINS";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!isPluginIndex(resolved)) {
      throw new Error(`${envKey}=${fromEnv} 不是有效的 plugins.json`);
    }
    const cacheKey =
      version === "teleproto" ? "teleprotoPlugins" : "mtcutePlugins";
    savePathCache({ [cacheKey]: resolved });
    return resolved;
  }

  const cache = loadPathCache();
  const cacheKey =
    version === "teleproto" ? "teleprotoPlugins" : "mtcutePlugins";
  if (cache[cacheKey] && isPluginIndex(cache[cacheKey]!)) {
    return cache[cacheKey]!;
  }

  let home: string;
  try {
    home = resolveRuntimeHome();
  } catch {
    home = os.homedir();
  }

  const names =
    version === "teleproto"
      ? ["TeleBox-Plugins", "TeleBox_Plugins", "telebox_plugins", "telebox-plugins"]
      : [
          "TeleBox-Next-Plugins",
          "TeleBox-Next_Plugins", // legacy
          "TeleBox_M_Plugins",
          "telebox_m_plugins",
          "telebox-next_plugins",
          "telebox-next-plugins",
        ];

  const candidates = [
    ...names.map((n) => path.join(PLUGIN_REPOS_DIR, n, "plugins.json")),
    ...names.map((n) => path.join(home, n, "plugins.json")),
    ...names.map((n) => path.join(path.dirname(home), n, "plugins.json")),
  ];
  for (const candidate of candidates) {
    if (isPluginIndex(candidate)) {
      savePathCache({ [cacheKey]: candidate });
      return candidate;
    }
  }

  // No plugin index found — TPM manages plugins, never auto-clone here.
  return null;
}
