const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const breakerSource = fs.readFileSync(
  path.join(__dirname, "../src/utils/channelGapBreaker.ts"),
  "utf8",
);
const loggerSource = fs.readFileSync(
  path.join(__dirname, "../src/utils/logger.ts"),
  "utf8",
);

test("channelGapBreaker does not depend on logger (no circular import)", () => {
  assert.doesNotMatch(
    breakerSource,
    /require\(["']\.\/logger["']\)|from\s+["']\.\/logger["']/,
  );
  assert.doesNotMatch(breakerSource, /\bgetLogger\b/);
});

test("logger still imports channelGapBreaker", () => {
  assert.match(
    loggerSource,
    /from\s+["'](?:\.\/|@utils\/)channelGapBreaker["']/,
  );
});
