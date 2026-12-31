// Pure command text parser. Intentionally has ZERO imports so it stays free
// of aliasDB/logger/cycles and is cheap to load and benchmark in isolation.

const SIMPLE_CMD_RE = /^[a-z0-9_]+$/i;

// aliasDB replaces the Map instance whenever the DB changes (never mutates in
// place), so caching maxAliasWords per Map reference via WeakMap is exact.
const maxAliasWordsCache = new WeakMap<Map<string, string>, number>();

function getMaxAliasWords(aliasMap: Map<string, string>): number {
  const cached = maxAliasWordsCache.get(aliasMap);
  if (cached !== undefined) return cached;

  let max = 0;
  for (const key of aliasMap.keys()) {
    const words = key.trim().split(/\s+/).filter(Boolean).length;
    if (words > max) max = words;
  }
  maxAliasWordsCache.set(aliasMap, max);
  return max;
}

export function parseCommandText(
  text: string,
  prefixes: string[],
  aliasMap: Map<string, string>
): string | null {
  if (!text) return null;

  const matched = prefixes.find((p) => text.startsWith(p));
  if (!matched) return null;

  const rest = text.slice(matched.length).trim();
  if (!rest) return null;

  const parts = rest.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  // Capping by maxAliasWords is mathematically exact: no alias with more than
  // maxAliasWords words can ever match, avoiding O(words²) work on long inputs.
  const maxAliasWords = getMaxAliasWords(aliasMap);
  const upper = Math.min(parts.length, maxAliasWords);
  for (let i = upper; i >= 1; i--) {
    const candidate = parts.slice(0, i).join(" ");
    if (aliasMap.get(candidate)) {
      return candidate;
    }
  }

  const cmd = parts[0];
  if (SIMPLE_CMD_RE.test(cmd)) return cmd;

  return null;
}
