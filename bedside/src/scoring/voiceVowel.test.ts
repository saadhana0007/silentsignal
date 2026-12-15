/* Realistic vowel moans: a glottal pulse train shaped by vowel formants, at laptop-mic levels.
   "mmm" (hummed) sits low; "aah" has its first formant near 750 Hz, so most of its
   energy is ABOVE 600 Hz. A detector tuned only on hums would miss open-mouth moans. */
import { describe, expect, it } from "vitest";
import { frameFeatures, VoiceWindow } from "./voice";

const SR = 48000;
const N = 2048;

/** Formant synthesis: impulse train at f0 through second-order resonators. */
function vowel(f0: number, formants: [number, number][], seconds: number, dbfs: number, seed = 1): Float32Array {
  const n = Math.round(seconds * SR);
  let x: Float32Array = new Float32Array(n);
  const period = SR / f0;
  for (let i = 0; i < n; i++) x[i] = i % Math.round(period * (1 + 0.01 * Math.sin(i / 3000))) === 0 ? 1 : 0;
  for (const [f, bw] of formants) {
    const r = Math.exp((-Math.PI * bw) / SR);
    const a1 = 2 * r * Math.cos((2 * Math.PI * f) / SR), a2 = -r * r;
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) y[i] = x[i] + a1 * (y[i - 1] ?? 0) + a2 * (y[i - 2] ?? 0);
    x = y;
  }
  let s = 0;
  for (const v of x) s += v * v;
  const g = 10 ** (dbfs / 20) / Math.sqrt(s / n);
  let rnd = seed;
  const noise = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5) * 2 * 10 ** (-62 / 20) * 1.7;
  return x.map((v) => v * g + noise());
}

const room = (seconds: number) => vowel(100, [[500, 100]], seconds, -200); // ≈ noise only (−62 dBFS)

function run(signal: Float32Array, startS = 0) {
  const w = new VoiceWindow();
  const out = [];
  let t = startS * 1000;
  for (let i = 0; i + N <= signal.length; i += SR / 10) {
    w.push(frameFeatures(signal.subarray(i, i + N), SR, (t += 100)));
    if (Math.round(t) % 2000 === 0) out.push(w.flush());
  }
  return out;
}

const concat = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
};

describe("real-sounding moans at laptop-mic levels", () => {
  const AAH: [number, number][] = [[750, 90], [1150, 110], [2500, 160]];
  const MMM: [number, number][] = [[250, 60], [1000, 200]];

  it("an open-mouth 'aah' moan is heard", () => {
    const out = run(concat(room(32), vowel(140, AAH, 6, -38)));
    const moanWindows = out.slice(-3);
    expect(moanWindows.map((w) => w.label)).toContain("moaning");
    expect(Math.max(...moanWindows.map((w) => w.score ?? 0))).toBeGreaterThan(0.5);
  });

  it("a hummed 'mmm' moan is heard", () => {
    const out = run(concat(room(32), vowel(130, MMM, 6, -40)));
    expect(out.slice(-3).map((w) => w.label)).toContain("moaning");
  });

  it("a loud cry is crying/shouting at a laptop mic's real level", () => {
    const out = run(concat(room(32), vowel(380, AAH, 4, -21)));
    expect(out.slice(-2).map((w) => w.label)).toContain("crying/shouting");
  });

  it("the quiet room stays quiet", () => {
    expect(run(room(40)).every((w) => w.label === "quiet")).toBe(true);
  });
});
