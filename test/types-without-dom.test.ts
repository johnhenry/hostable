import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The emitted declarations are what a consumer compiles. A Node project often has `"lib": ["ES2023"]` and gets
// `Request`, `Response` and `Headers` from @types/node, which does not declare names that exist only in TypeScript's DOM
// lib, such as `HeadersInit` (issue #33).
const root = fileURLToPath(new URL("../../", import.meta.url));
const declarations = ["dist/src/index.d.ts", "dist/src/jsx-runtime.d.ts"];

test("the emitted declarations compile without the DOM lib", () => {
  for (const file of declarations) assert.ok(existsSync(join(root, file)), `${file} is missing`);
  const manifest = createRequire(import.meta.url).resolve("typescript/package.json");
  const tsc = join(dirname(manifest), JSON.parse(readFileSync(manifest, "utf8")).bin.tsc);
  const options = "--ignoreConfig --noEmit --strict --skipLibCheck false --pretty false --listFiles --lib es2023 --types node --target es2023 --module nodenext";
  const { stdout, stderr, error } = spawnSync(process.execPath, [tsc, ...options.split(" "), ...declarations], { cwd: root, encoding: "utf8" });
  assert.ifError(error);
  // --listFiles shows that tsc really read them.
  assert.match(stdout.replaceAll("\\", "/"), /dist\/src\/index\.d\.ts$/m, stdout + stderr);
  // Only hostable's own declarations: errors inside other packages' are theirs. "error TS" without a file is a bad option.
  const problems = stdout.split(/\r?\n/).filter((line) => /^(dist[\\/]src[\\/].*: )?error TS/.test(line));
  assert.deepEqual(problems, []);
});
