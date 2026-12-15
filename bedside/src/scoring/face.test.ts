import { describe, expect, it } from "vitest";
import { actionUnits, EyeClosureTracker, FaceWindow, scoreFrame, toBlendshapeMap, type Blendshapes } from "./face";

const both = (base: string, v: number): Blendshapes => ({ [`${base}Left`]: v, [`${base}Right`]: v });

const NEUTRAL: Blendshapes = {
  ...both("browDown", 0.05), ...both("cheekSquint", 0.03), ...both("eyeSquint", 0.1),
  ...both("noseSneer", 0.01), ...both("mouthUpperUp", 0.04), ...both("eyeBlink", 0.1),
  ...both("mouthStretch", 0.02), jawOpen: 0.03,
};
const GRIMACE: Blendshapes = {
  ...NEUTRAL, ...both("browDown", 0.6), ...both("cheekSquint", 0.4), ...both("eyeSquint", 0.65),
  ...both("noseSneer", 0.35), ...both("mouthUpperUp", 0.2),
};

describe("face score", () => {
  it("neutral face scores near zero with no cues", () => {
    const f = scoreFrame(actionUnits(NEUTRAL, false));
    expect(f.score).toBeLessThan(0.05);
    expect(f.cues).toEqual([]);
  });

  it("grimace scores high with PSPI cues, strongest first", () => {
    const f = scoreFrame(actionUnits(GRIMACE, false));
    expect(f.score).toBeGreaterThan(0.65);
    expect(f.cues[0]).toBe("brow lowering");
    expect(f.cues).toContain("eye squeeze");
    expect(f.cues).toContain("nose wrinkle");
  });

  it("a real-camera grimace (brows half down, eyes squeezed) reads as clear pain, a frown alone does not", () => {
    // Blendshape levels measured from a laptop-camera grimace that the old 0–1 sum scored ~0.2.
    const real = { ...NEUTRAL, browDownLeft: 0.35, browDownRight: 0.35, eyeSquintLeft: 0.45, eyeSquintRight: 0.45, cheekSquintLeft: 0.25, cheekSquintRight: 0.25 };
    expect(scoreFrame(actionUnits(real, false)).score).toBeGreaterThan(0.6);
    const concentrating = { ...NEUTRAL, browDownLeft: 0.25, browDownRight: 0.25 };
    expect(scoreFrame(actionUnits(concentrating, false)).score).toBeLessThan(0.3);
  });

  it("score is clipped to 0..1", () => {
    const max: Blendshapes = Object.fromEntries(Object.keys({ ...GRIMACE }).map((k) => [k, 1]));
    expect(scoreFrame(actionUnits(max, true)).score).toBeLessThanOrEqual(1);
  });

  it("a smile is not pain (PAINAD scores smiling 0)", () => {
    // Values observed from MediaPipe on a smiling portrait: cheeks/eyes and upper lip also move.
    const smile = { ...NEUTRAL, ...both("mouthSmile", 0.95), ...both("eyeSquint", 0.7), ...both("cheekSquint", 0.5), ...both("mouthUpperUp", 0.7) };
    const f = scoreFrame(actionUnits(smile, false));
    expect(f.score).toBeLessThan(0.15);
    expect(f.cues).not.toContain("eye squeeze");
    expect(f.cues).not.toContain("upper lip raise");
  });

  it("smile suppression does not touch a grimace without a smile", () => {
    const f = scoreFrame(actionUnits(GRIMACE, false));
    expect(f.aus.smile).toBe(0);
    expect(f.score).toBeGreaterThan(0.65);
  });

  it("labels the stronger of AU9 / AU10", () => {
    const lip = { ...NEUTRAL, ...both("mouthUpperUp", 0.5) };
    expect(scoreFrame(actionUnits(lip, false)).cues).toContain("upper lip raise");
  });

  it("converts MediaPipe categories to a map", () => {
    expect(toBlendshapeMap([{ categoryName: "jawOpen", score: 0.4 }])).toEqual({ jawOpen: 0.4 });
  });
});

describe("eye closure (AU43)", () => {
  const shut = { ...NEUTRAL, ...both("eyeBlink", 0.9) };

  it("ignores a normal blink", () => {
    const t = new EyeClosureTracker();
    expect(t.update(shut, 0)).toBe(false);
    expect(t.update(shut, 150)).toBe(false);
    expect(t.update(NEUTRAL, 250)).toBe(false);
  });

  it("counts eyes held shut for more than 0.5 s", () => {
    const t = new EyeClosureTracker();
    t.update(shut, 0);
    expect(t.update(shut, 400)).toBe(false);
    expect(t.update(shut, 600)).toBe(true);
    expect(scoreFrame(actionUnits(shut, true)).cues).toContain("eyes held shut");
  });

  it("closure is zero when not held, even with eyes shut this frame", () => {
    expect(actionUnits(shut, false).au43).toBe(0);
  });
});

describe("2-second window", () => {
  it("reports face not visible instead of 0", () => {
    const w = new FaceWindow();
    for (let i = 0; i < 10; i++) w.push(i < 2 ? scoreFrame(actionUnits(NEUTRAL, false)) : null);
    expect(w.flush()).toEqual({ score: null, cues: [], reason: "face not visible" });
  });

  it("empty window is not visible", () => {
    expect(new FaceWindow().flush().score).toBeNull();
  });

  it("a brief grimace is not diluted away", () => {
    const w = new FaceWindow();
    for (let i = 0; i < 24; i++) w.push(scoreFrame(actionUnits(i < 10 ? GRIMACE : NEUTRAL, false)));
    const s = w.flush();
    expect(s.score!).toBeGreaterThan(0.5);
    expect(s.cues).toContain("brow lowering");
    expect(s.features?.visible_fraction).toBe(1);
  });

  it("drops cues seen in only a frame or two", () => {
    const w = new FaceWindow();
    for (let i = 0; i < 20; i++) w.push(scoreFrame(actionUnits(i === 0 ? GRIMACE : NEUTRAL, false)));
    expect(w.flush().cues).toEqual([]);
  });

  it("flush clears the window", () => {
    const w = new FaceWindow();
    w.push(scoreFrame(actionUnits(GRIMACE, false)));
    w.flush();
    expect(w.size).toBe(0);
  });
});
