import { describe, expect, it } from "vitest";
import { MotionWindow, summariseMotion, toPoseFrame, type Landmark } from "./motion";

/** Build 33 pose landmarks (image coords 0–1). Shoulders 0.2 apart at y=0.4. */
function pose(opts: { lw?: [number, number]; rw?: [number, number]; shift?: number; hidden?: boolean } = {}): Landmark[] {
  const s = opts.shift ?? 0;
  const lm: Landmark[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0.1 }));
  const set = (i: number, x: number, y: number) => (lm[i] = { x: x + s, y, visibility: opts.hidden ? 0.1 : 0.95 });
  set(11, 0.6, 0.4); // patient's left shoulder (appears on image right)
  set(12, 0.4, 0.4);
  set(13, 0.65, 0.55);
  set(14, 0.35, 0.55);
  set(15, ...(opts.lw ?? [0.66, 0.7]));
  set(16, ...(opts.rw ?? [0.34, 0.7]));
  return lm;
}

const frames = (gen: (i: number) => Landmark[], n = 11, dtMs = 200) =>
  Array.from({ length: n }, (_, i) => toPoseFrame(gen(i), i * dtMs));

describe("motion score", () => {
  it("still patient scores ~0 with no cues", () => {
    const s = summariseMotion(frames(() => pose()));
    expect(s.score).toBeLessThan(0.05);
    expect(s.cues).toEqual([]);
  });

  it("small landmark jitter is ignored", () => {
    const s = summariseMotion(frames((i) => pose({ lw: [0.66 + (i % 2) * 0.004, 0.7], rw: [0.34, 0.7 - (i % 2) * 0.004] })));
    expect(s.score).toBeLessThan(0.05);
  });

  it("a fidgeting left hand → 'restless left hand'", () => {
    const s = summariseMotion(frames((i) => pose({ lw: [0.66 + (i % 2 ? 0.06 : -0.04), 0.7 + (i % 3) * 0.03] })));
    expect(s.cues[0]).toBe("restless left hand");
    expect(s.score!).toBeGreaterThan(0.4);
  });

  it("guarding: right hand still on the torso while the left moves", () => {
    const s = summariseMotion(frames((i) => pose({ lw: [0.72 + (i % 2 ? 0.07 : -0.05), 0.6], rw: [0.48, 0.6] })));
    expect(s.cues).toContain("guarding right arm");
    expect(s.cues).toContain("restless left hand");
  });

  it("whole-body shifting → 'restless upper body'", () => {
    const s = summariseMotion(frames((i) => pose({ shift: i % 2 ? 0.05 : -0.05 })));
    expect(s.cues).toContain("restless upper body");
  });

  it("guessed (low-visibility) wrists jittering on a still image are ignored", () => {
    const s = summariseMotion(frames((i) => pose({ lw: [0.45 - (i % 2) * 0.07, 0.75], rw: [0.47 - (i % 2) * 0.04, 0.74] })
      .map((l, k) => (k === 15 || k === 16 ? { ...l, visibility: 0.62 } : l))));
    expect(s.score).toBeLessThan(0.05);
    expect(s.cues).toEqual([]);
  });

  it("not enough visible frames → null, not 0", () => {
    const s = summariseMotion(frames(() => pose({ hidden: true })));
    expect(s).toEqual({ score: null, cues: [] });
  });

  it("normalised by shoulder width: same movement far away scores the same", () => {
    const near = summariseMotion(frames((i) => pose({ lw: [0.66 + (i % 2) * 0.06, 0.7] })));
    // Far: everything at half size around (0.5, 0.4)
    const far = summariseMotion(frames((i) => pose({ lw: [0.66 + (i % 2) * 0.06, 0.7] }).map((l) => ({ ...l, x: 0.5 + (l.x - 0.5) / 2, y: 0.4 + (l.y - 0.4) / 2 }))));
    expect(far.score!).toBeCloseTo(near.score!, 2);
  });

  it("window carries the last frame over so velocity starts immediately", () => {
    const w = new MotionWindow();
    for (let i = 0; i < 10; i++) w.push(toPoseFrame(pose(), i * 200));
    w.flush();
    for (let i = 10; i < 20; i++) w.push(toPoseFrame(pose(), i * 200));
    expect(w.flush().score).toBeLessThan(0.05);
  });
});
