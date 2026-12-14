import { describe, expect, it } from "vitest";
import { MODEL_FORMAT, modelScore, predict, validateModel, type PainModel } from "./painModel";

const tiny = (): PainModel => ({
  format: MODEL_FORMAT,
  kind: "logreg",
  classes: ["none", "mild", "strong"],
  features: ["browDownLeft", "eyeSquintLeft"],
  scaler: { mean: [0, 0], scale: [1, 1] },
  layers: [{ weights: [[-4, -4], [2, 2], [6, 6]], bias: [2, 0, -4], activation: "softmax" }],
  metadata: { trained_on: "test", synthetic: true, cv_macro_f1: 0.5, created: "t" },
});

describe("trained face model runtime", () => {
  it("probabilities sum to 1 and follow the weights", () => {
    const relaxed = predict(tiny(), { browDownLeft: 0, eyeSquintLeft: 0 });
    const grimace = predict(tiny(), { browDownLeft: 1, eyeSquintLeft: 1 });
    expect(relaxed.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    expect(relaxed[0]).toBeGreaterThan(0.8);
    expect(grimace[2]).toBeGreaterThan(0.8);
    expect(modelScore(grimace)).toBeGreaterThan(modelScore(relaxed));
  });

  it("relu hidden layers work", () => {
    const m = tiny();
    m.layers = [
      { weights: [[1, 0], [0, -1]], bias: [0, 0], activation: "relu" },
      { weights: [[0, 0], [1, 0], [2, 0]], bias: [0, 0, 0], activation: "softmax" },
    ];
    const p = predict(m, { browDownLeft: 2, eyeSquintLeft: 5 });
    expect(p[2]).toBeGreaterThan(p[1]); // second hidden unit was clipped to 0
  });

  it("rejects files it can't run, with a reason", () => {
    expect(() => validateModel({ ...tiny(), format: "other/9" })).toThrow(/format/);
    expect(() => validateModel({ ...tiny(), classes: ["a", "b", "c"] })).toThrow(/classes/);
    const bad = tiny();
    bad.layers[0].weights[1] = [1];
    expect(() => validateModel(bad)).toThrow(/layer 0/);
  });

  // The exported model carries reference inputs with the probabilities scikit-learn produced.
  // Empty when `python -m ml.train` hasn't been run yet, so the test is skipped rather than failing.
  const exported = Object.values(import.meta.glob("../../../ml/artifacts/pain_classifier.json", { eager: true, import: "default" }))[0];
  it.skipIf(!exported)("gives the same probabilities as the Python model it was exported from", () => {
    const m = validateModel(exported);
    expect(m.features).toHaveLength(52);
    for (const ref of m.reference!) {
      const bs = Object.fromEntries(m.features.map((n, i) => [n, ref.input[i]]));
      predict(m, bs).forEach((p, i) => expect(p).toBeCloseTo(ref.probs[i], 5));
    }
  });
});
