#!/usr/bin/env node
/* One-time setup: Python venv + backend packages, npm packages for both web apps,
   MediaPipe models for the bedside app, and a .env from the template (keys optional).
   Safe to re-run. */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";
const VENV_PY = join(ROOT, ".venv", WIN ? "Scripts/python.exe" : "bin/python");

const step = (s) => console.log(`\n\x1b[1m▸ ${s}\x1b[0m`);
function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { stdio: "inherit", cwd: ROOT, ...opts });
  if (r.status !== 0) {
    console.error(`\x1b[31m✗ Failed: ${cmd} ${argv.join(" ")}\x1b[0m`);
    process.exit(r.status ?? 1);
  }
}

/** First interpreter that is Python ≥ 3.11 (the backend's tested version). */
function findPython() {
  const candidates = WIN ? [["py", ["-3.11"]], ["py", ["-3"]], ["python", []]] : [["python3.11", []], ["python3", []], ["python", []]];
  for (const [cmd, pre] of candidates) {
    const r = spawnSync(cmd, [...pre, "-c", "import sys; print(sys.version_info >= (3, 11))"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "True") return [cmd, pre];
  }
  return null;
}

if (!existsSync(VENV_PY)) {
  step("Creating the Python environment (.venv)");
  const py = findPython();
  if (!py) {
    console.error("\x1b[31m✗ Python 3.11 or newer not found. Install it from python.org, then re-run npm run setup.\x1b[0m");
    process.exit(1);
  }
  run(py[0], [...py[1], "-m", "venv", ".venv"]);
}

step("Installing backend packages");
run(VENV_PY, ["-m", "pip", "install", "--disable-pip-version-check", "-q", "-r", "backend/requirements.txt"]);

for (const app of ["dashboard", "bedside"]) {
  step(`Installing ${app} packages`);
  run("npm install --no-fund --no-audit", [], { cwd: join(ROOT, app), shell: true });
}

step("Fetching the on-device MediaPipe models (once, ~10 MB)");
run("npm run assets", [], { cwd: join(ROOT, "bedside"), shell: true });

if (!existsSync(join(ROOT, ".env"))) {
  copyFileSync(join(ROOT, ".env.example"), join(ROOT, ".env"));
  step("Created .env from .env.example (add Gemini / ElevenLabs keys there; everything works without them)");
}

console.log("\n\x1b[32m✓ Setup done.\x1b[0m Start everything with:  npm run dev\n");
