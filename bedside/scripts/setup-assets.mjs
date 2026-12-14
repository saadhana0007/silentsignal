// Copies MediaPipe's WASM runtime out of node_modules and downloads the official
// model files into public/, so the bedside app works fully offline at the venue.
// Runs automatically before `npm run dev` / `npm run build`. Idempotent.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wasmSrc = join(root, "node_modules", "@mediapipe", "tasks-vision", "wasm");
const wasmDst = join(root, "public", "mediapipe", "wasm");
const modelDir = join(root, "public", "models");

// Official Google MediaPipe model files (float16).
const MODELS = {
  "face_landmarker.task":
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
  "pose_landmarker_lite.task":
    "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
};

mkdirSync(wasmDst, { recursive: true });
for (const f of readdirSync(wasmSrc)) {
  const dst = join(wasmDst, f);
  if (!existsSync(dst) || statSync(dst).size !== statSync(join(wasmSrc, f)).size) {
    copyFileSync(join(wasmSrc, f), dst);
    console.log(`[assets] copied wasm/${f}`);
  }
}

mkdirSync(modelDir, { recursive: true });
for (const [name, url] of Object.entries(MODELS)) {
  const dst = join(modelDir, name);
  if (existsSync(dst) && statSync(dst).size > 100_000) continue;
  try {
    console.log(`[assets] downloading ${name} …`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    writeFileSync(dst, Buffer.from(await res.arrayBuffer()));
    console.log(`[assets] saved models/${name} (${(statSync(dst).size / 1e6).toFixed(1)} MB)`);
  } catch (e) {
    console.warn(`[assets] could not download ${name}: ${e.message}. Download it manually from\n  ${url}\ninto public/models/.`);
  }
}
