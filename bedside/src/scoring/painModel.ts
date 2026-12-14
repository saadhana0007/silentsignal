/* Optional trained face-pain classifier (feature flag VITE_FACE_MODEL=on, or ?facemodel=on).

   Produced by `python -m ml.train … --install` as /models/pain_classifier.json: the same weights
   as the ONNX export, evaluated here with plain arithmetic (standardise → dense layers → softmax)
   so the phone needs no extra runtime. Input is the 52 blendshapes of one frame, so it runs
   on what MediaPipe already gives us and nothing new leaves the device.

   It only replaces the face SCORE. Cue words still come from the action-unit rules, so every
   alert keeps a plain-language reason. Any problem loading it → null → rules, never a crash. */
import type { Blendshapes } from "./face";

export const MODEL_FORMAT = "silentsignal-pain-classifier/1";
export const CLASSES = ["none", "mild", "strong"] as const;

interface Layer {
  weights: number[][]; // [out][in]
  bias: number[];
  activation: "relu" | "softmax";
}

export interface PainModel {
  format: string;
  kind: string;
  classes: string[];
  features: string[];
  scaler: { mean: number[]; scale: number[] };
  layers: Layer[];
  metadata: { trained_on: string; synthetic: boolean; cv_macro_f1: number; baseline_au_sum_macro_f1?: number; created: string };
  reference?: { input: number[]; probs: number[] }[];
}

/** Throws with a readable reason if the file isn't a model this code can run. */
export function validateModel(doc: unknown): PainModel {
  const m = doc as PainModel;
  const fail = (why: string): never => {
    throw new Error(`pain model rejected: ${why}`);
  };
  if (!m || m.format !== MODEL_FORMAT) fail(`format is ${String(m?.format)}, expected ${MODEL_FORMAT}`);
  if (JSON.stringify(m.classes) !== JSON.stringify(CLASSES)) fail("classes must be none/mild/strong");
  const n = m.features?.length ?? 0;
  if (!n || m.scaler?.mean?.length !== n || m.scaler?.scale?.length !== n) fail("scaler doesn't match features");
  let width = n;
  for (const [i, l] of (m.layers ?? []).entries()) {
    if (!l.weights.every((row) => row.length === width) || l.bias.length !== l.weights.length) fail(`layer ${i} shape`);
    width = l.weights.length;
  }
  if (!m.layers?.length || width !== CLASSES.length || m.layers.at(-1)!.activation !== "softmax") fail("output layer");
  return m;
}

/** Class probabilities [none, mild, strong] for one frame. A missing blendshape is treated as
 *  0 here (MediaPipe always sends all 52; the Python side is strict about it). */
export function predict(m: PainModel, bs: Blendshapes): number[] {
  let h = m.features.map((name, i) => ((bs[name] ?? 0) - m.scaler.mean[i]) / m.scaler.scale[i]);
  for (const l of m.layers) {
    const z = l.weights.map((row, o) => row.reduce((s, w, i) => s + w * h[i], l.bias[o]));
    if (l.activation === "relu") h = z.map((v) => Math.max(0, v));
    else {
      const mx = Math.max(...z);
      const e = z.map((v) => Math.exp(v - mx));
      const sum = e.reduce((s, v) => s + v, 0);
      h = e.map((v) => v / sum);
    }
  }
  return h;
}

/** 0–1 face score from the probabilities: mild counts half, strong counts fully. */
export const modelScore = (p: number[]) => Math.min(1, Math.max(0, 0.5 * p[1] + p[2]));

export function faceModelEnabled(): boolean {
  const q = new URLSearchParams(location.search).get("facemodel");
  if (q !== null) return q === "on" || q === "1";
  return import.meta.env.VITE_FACE_MODEL === "on";
}

export async function loadPainModel(url = `${import.meta.env.BASE_URL}models/pain_classifier.json`): Promise<PainModel | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url} (run python -m ml.train … --install)`);
    const m = validateModel(await r.json());
    if (m.metadata.synthetic) console.warn("Face model was trained on SYNTHETIC data: demo only, not for patients.");
    return m;
  } catch (e) {
    console.warn("Trained face model unavailable; using the action-unit rules.", e);
    return null;
  }
}
