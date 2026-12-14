#!/usr/bin/env node
/* Everything a reviewer would run: backend tests, bedside scoring tests, and type-check +
   production build of both web apps. Stops at the first failure. */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PY = join(ROOT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

const steps = [
  ["Backend tests (pytest)", `"${PY}" -m pytest -q`, ROOT],
  ["Bedside scoring tests (vitest)", "npx vitest run", join(ROOT, "bedside")],
  ["Bedside type-check + build", "npm run build", join(ROOT, "bedside")],
  ["Dashboard type-check + build", "npm run build", join(ROOT, "dashboard")],
];
for (const [label, cmd, cwd] of steps) {
  console.log(`\n\x1b[1m▸ ${label}\x1b[0m`);
  const r = spawnSync(cmd, { cwd, shell: true, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`\x1b[31m✗ ${label} failed\x1b[0m`);
    process.exit(r.status ?? 1);
  }
}
console.log("\n\x1b[32m✓ All checks passed.\x1b[0m\n");
