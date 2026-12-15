#!/usr/bin/env node
/* Start SilentSignal with one command: API (FastAPI :8000), ward dashboard (:5173) and
   bedside app (:5174), with labelled logs. Ctrl+C stops all three.

     npm run dev            everything on this laptop (camera works on localhost)
     npm run dev -- --https dashboard + bedside over HTTPS, for phones on the same Wi-Fi
     npm run demo           also replays the scripted night shift, from a fresh ward, on a loop

   A service whose port is already in use is reused, not started twice. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";
const args = new Set(process.argv.slice(2));
const HTTPS = args.has("--https");
const DEMO = args.has("--demo");
const PY = join(ROOT, ".venv", WIN ? "Scripts/python.exe" : "bin/python");

const color = (c, s) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);
const say = (s) => console.log(color("1", "▸ ") + s);
const fail = (s) => {
  console.error(color("31", "✗ ") + s);
  process.exit(1);
};

// ------------------------------------------------------------------ preflight
if (!existsSync(PY)) fail("No Python environment yet. Run `npm run setup` first (one time).");
for (const app of ["dashboard", "bedside"]) {
  if (!existsSync(join(ROOT, app, "node_modules"))) fail(`${app}/ has no node_modules. Run \`npm run setup\` first.`);
}

const portBusy = (port) =>
  new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    sock.setTimeout(400);
    sock.once("connect", () => (sock.destroy(), resolve(true)));
    sock.once("timeout", () => (sock.destroy(), resolve(false)));
    sock.once("error", () => resolve(false));
  });

// ------------------------------------------------------------------ services
const SERVICES = [
  { name: "api", tint: "36", port: 8000, cwd: ROOT, cmd: PY, argv: ["-m", "uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"] },
  { name: "ward", tint: "35", port: 5173, cwd: join(ROOT, "dashboard"), shell: HTTPS ? "npm run dev:https" : "npm run dev" },
  { name: "bedside", tint: "33", port: 5174, cwd: join(ROOT, "bedside"), shell: HTTPS ? "npm run dev:https" : "npm run dev" },
];

const children = [];
let stopping = false;

function pipe(stream, label) {
  createInterface({ input: stream }).on("line", (line) => {
    if (line.trim()) console.log(`${label} ${line}`);
  });
}

function start(svc) {
  const label = color(svc.tint, svc.name.padEnd(7));
  const child = svc.shell
    ? spawn(svc.shell, { cwd: svc.cwd, shell: true, detached: !WIN, env: { ...process.env, FORCE_COLOR: "1" } })
    : spawn(svc.cmd, svc.argv, { cwd: svc.cwd, detached: !WIN, env: { ...process.env, PYTHONUNBUFFERED: "1" } });
  pipe(child.stdout, label);
  pipe(child.stderr, label);
  child.on("exit", (code) => {
    if (!stopping) console.log(`${label} ${color("31", `stopped (exit ${code}). The other services keep running; Ctrl+C to quit.`)}`);
  });
  children.push(child);
  return child;
}

function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (WIN) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  say("Stopping…");
  children.forEach(killTree);
  setTimeout(() => process.exit(0), 300);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function waitForApi(timeoutMs = 40000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch("http://127.0.0.1:8000/health");
      if (r.ok) return await r.json();
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

const lanIp = () =>
  Object.values(networkInterfaces()).flat()
    .find((n) => n && n.family === "IPv4" && !n.internal && !n.address.startsWith("169.254"))?.address;

// ------------------------------------------------------------------ go
say("Starting SilentSignal…");
for (const svc of SERVICES) {
  if (await portBusy(svc.port)) {
    say(`${svc.name}: port ${svc.port} already in use, reusing what's running there.`);
    if (svc.name === "api") {
      console.log(color("33", "  ! That API copy keeps the .env it started with: changes to keys or ALERT_* settings won't apply\n" +
        "    until it is stopped. Close the other window running uvicorn (or end its python.exe), then run this again."));
    }
  } else start(svc);
}

const health = await waitForApi();
if (!health) {
  console.error(color("31", "✗ The API didn't answer on :8000 within 40 s. See the [api] lines above."));
} else {
  const ip = lanIp();
  const scheme = HTTPS ? "https" : "http";
  const on = (v) => (v ? color("32", "on") : color("2", "off (fallback)"));
  console.log(
    [
      "",
      color("1", "  SilentSignal is running"),
      `  Ward dashboard   ${scheme}://localhost:5173${ip ? `   (nurse phone: ${scheme}://${ip}:5173${HTTPS ? ", accept the certificate warning" : ""})` : ""}`,
      `  Bedside app      ${scheme}://localhost:5174${HTTPS && ip ? `   (bedside phone: https://${ip}:5174, accept the certificate warning)` : ""}`,
      `  API docs         http://localhost:8000/docs`,
      `  Gemini ${on(health.integrations?.gemini)} · ElevenLabs ${on(health.integrations?.elevenlabs)}   (keys go in .env)`,
      !HTTPS ? color("2", "  Phones need HTTPS for the camera and pop-up notifications: npm run dev -- --https") : "",
      color("2", "  Ctrl+C stops everything."),
      "",
    ].filter((l) => l !== "").join("\n") + "\n",
  );
  if (DEMO) {
    say("Replaying the night-shift scenario (fresh ward, on a loop, nurse confirms automatically)…");
    start({ name: "demo", tint: "32", cwd: ROOT, cmd: PY, argv: ["-m", "backend.demo_replay", "--fresh", "--loop", "--auto-feedback"] });
  }
}
if (!children.length) {
  say("Everything was already running. Nothing to stop.");
  process.exit(0);
}
