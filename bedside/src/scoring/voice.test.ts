import { describe, expect, it } from "vitest";
import { classifyWindow, frameFeatures, NoiseFloor, VoiceWindow, zeroCrossingRate, type AudioFrameFeatures } from "./voice";

const SR = 48000;
const N = 2048;
let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

/** One analysis frame: sum of harmonics (f0, 2f0, …) + room hiss. */
function frame(f0: number, amp: number, harmonics = 1, hiss = 0.002, phase = 0): Float32Array {
  const x = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    let v = 0;
    for (let h = 1; h <= harmonics; h++) v += Math.sin((2 * Math.PI * f0 * h * (i + phase)) / SR) / h;
    x[i] = amp * v + hiss * rand();
  }
  return x;
}
const quietFrame = () => frame(0, 0, 1, 0.002);

/** 2 s of frames every 100 ms from a generator. */
function windowOf(gen: (i: number) => Float32Array, startMs = 0): AudioFrameFeatures[] {
  return Array.from({ length: 20 }, (_, i) => frameFeatures(gen(i), SR, startMs + i * 100));
}
const FLOOR = -54; // ≈ level of 0.002 hiss

describe("per-frame features", () => {
  it("voiced tone has low ZCR, hiss has high ZCR", () => {
    expect(zeroCrossingRate(frame(200, 0.2, 1, 0))).toBeLessThan(0.02);
    expect(zeroCrossingRate(quietFrame())).toBeGreaterThan(0.3);
  });

  it("a 200 Hz moan puts most energy in the 100–600 Hz band", () => {
    const f = frameFeatures(frame(200, 0.2, 3), SR, 0);
    expect(f.moanBandShare).toBeGreaterThan(0.8);
    expect(f.centroidHz).toBeLessThan(600);
  });
});

describe("noise floor", () => {
  it("learns the room level over 30 s and then holds it", () => {
    const nf = new NoiseFloor();
    for (let t = 0; t <= 30000; t += 100) nf.add(frameFeatures(quietFrame(), SR, t));
    expect(nf.calibrated).toBe(true);
    const learned = nf.db;
    expect(learned).toBeGreaterThan(-60);
    expect(learned).toBeLessThan(-50);
    nf.add(frameFeatures(frame(200, 0.5), SR, 31000)); // loud later: floor must not move
    expect(nf.db).toBe(learned);
  });

  it("a cough during learning doesn't raise the floor (20th percentile)", () => {
    const nf = new NoiseFloor();
    for (let t = 0; t <= 30000; t += 100) nf.add(frameFeatures(t % 3000 === 0 ? frame(300, 0.5, 4) : quietFrame(), SR, t));
    expect(nf.db).toBeLessThan(-50);
  });
});

describe("2-second classification", () => {
  it("silence is quiet with a low score", () => {
    const s = classifyWindow(windowOf(quietFrame), FLOOR, 0);
    expect(s.label).toBe("quiet");
    expect(s.score).toBeLessThan(0.1);
  });

  it("a sustained low moan is 'moaning'", () => {
    const s = classifyWindow(windowOf((i) => frame(180, 0.02, 3, 0.002, i * 4800)), FLOOR, 0);
    expect(s.label).toBe("moaning");
    expect(s.score!).toBeGreaterThan(0.5);
  });

  it("choppy speech-like bursts (0.2 s syllables) are not moaning", () => {
    const s = classifyWindow(windowOf((i) => (i % 4 < 2 ? frame(180, 0.02, 3) : quietFrame())), FLOOR, 0);
    expect(s.label).toBe("quiet");
    expect(s.score!).toBeLessThanOrEqual(0.25);
  });

  it("very loud voiced sound is 'crying/shouting' and scores highest", () => {
    const s = classifyWindow(windowOf(() => frame(450, 0.6, 5)), FLOOR, 0);
    expect(s.label).toBe("crying/shouting");
    expect(s.score!).toBeGreaterThan(0.75);
  });

  it("broadband noise (rustling) is not distress", () => {
    const s = classifyWindow(windowOf(() => frame(0, 0, 1, 0.1)), FLOOR, 0);
    expect(s.label).toBe("quiet");
  });

  it("sustained moaning scores higher over time", () => {
    const w = new VoiceWindow();
    for (let t = 0; t <= 30000; t += 100) w.push(frameFeatures(quietFrame(), SR, t)); // learn the room first
    w.flush();
    const moan = (i: number) => frame(180, 0.02, 3, 0.002, i * 4800);
    const scores: number[] = [];
    for (let win = 0; win < 4; win++) {
      for (let i = 0; i < 20; i++) w.push(frameFeatures(moan(i), SR, 35000 + win * 2000 + i * 100));
      scores.push(w.flush().score!);
    }
    expect(scores[3]).toBeGreaterThan(scores[0]);
  });

  it("after digital silence, a moderate moan is still 'moaning', not shouting", () => {
    const w = new VoiceWindow();
    for (let t = 0; t <= 30000; t += 100) w.push(frameFeatures(new Float32Array(N), SR, t));
    w.flush();
    for (let i = 0; i < 20; i++) w.push(frameFeatures(frame(180, 0.07, 3, 0, i * 4800), SR, 31000 + i * 100));
    expect(w.flush().label).toBe("moaning");
  });

  it("empty window has no score", () => {
    expect(classifyWindow([], FLOOR, 0).score).toBeNull();
  });
});
