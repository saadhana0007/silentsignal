/* Face pain score from MediaPipe blendshapes — pure functions, unit-tested.
   Runs on the bedside device; only the resulting numbers and cue labels are sent. */
import {
  CUE_LABEL, CUE_MIN, CUE_WINDOW_FRACTION, EYE_CLOSED_RAW, FACE_FULL_SUM, EYE_CLOSURE_HOLD_MS, MIN_VISIBLE_FRACTION, RANGES,
  SMILE_HIDES_CUES_ABOVE, SMILE_SUPPRESSION, WEIGHTS, type Range,
} from "./painConfig";

export type Blendshapes = Record<string, number>;

export interface AUs {
  au4: number;
  au6: number;
  au7: number;
  au9: number;
  au10: number;
  au43: number;
  mouthStretch: number;
  jawOpen: number;
  smile: number; // AU12 lip-corner pull — used to suppress smiles, not scored as pain
}

export interface FaceFrame {
  score: number; // 0–1
  aus: AUs;
  cues: string[]; // ordered by contribution
}

const clip01 = (x: number) => Math.min(1, Math.max(0, x));
const scale = (v: number, r: Range) => clip01((v - r.floor) / (r.full - r.floor));
const pair = (bs: Blendshapes, base: string) => ((bs[`${base}Left`] ?? 0) + (bs[`${base}Right`] ?? 0)) / 2;

/** Convert MediaPipe's category list into a name → score map. */
export function toBlendshapeMap(categories: { categoryName: string; score: number }[]): Blendshapes {
  const out: Blendshapes = {};
  for (const c of categories) out[c.categoryName] = c.score;
  return out;
}

/** Tracks how long the eyes have been closed, so normal blinks (~150 ms) are ignored. */
export class EyeClosureTracker {
  private closedSince: number | null = null;

  /** @returns true if the eyes have been closed continuously for ≥ EYE_CLOSURE_HOLD_MS. */
  update(bs: Blendshapes, tMs: number): boolean {
    const closed = pair(bs, "eyeBlink") >= EYE_CLOSED_RAW;
    if (!closed) {
      this.closedSince = null;
      return false;
    }
    this.closedSince ??= tMs;
    return tMs - this.closedSince >= EYE_CLOSURE_HOLD_MS;
  }

  reset(): void {
    this.closedSince = null;
  }
}

export function actionUnits(bs: Blendshapes, eyesHeldShut: boolean): AUs {
  return {
    au4: scale(pair(bs, "browDown"), RANGES.browDown),
    au6: scale(pair(bs, "cheekSquint"), RANGES.cheekSquint),
    au7: scale(pair(bs, "eyeSquint"), RANGES.eyeSquint),
    au9: scale(pair(bs, "noseSneer"), RANGES.noseSneer),
    au10: scale(pair(bs, "mouthUpperUp"), RANGES.mouthUpperUp),
    au43: eyesHeldShut ? scale(pair(bs, "eyeBlink"), RANGES.eyeBlink) : 0,
    mouthStretch: scale(pair(bs, "mouthStretch"), RANGES.mouthStretch),
    jawOpen: scale(bs.jawOpen ?? 0, RANGES.jawOpen),
    smile: scale(pair(bs, "mouthSmile"), RANGES.mouthSmile),
  };
}

/** Cues a smile also produces; hidden when the face is clearly smiling. */
const SMILE_LOOKALIKES: string[] = [CUE_LABEL.au6_7, CUE_LABEL.au10];

/** PSPI-style weighted score (0–1) + human-readable cues, strongest first. */
export function scoreFrame(aus: AUs): FaceFrame {
  const groups: { key: keyof typeof WEIGHTS; value: number; label: string }[] = [
    { key: "au4", value: aus.au4, label: CUE_LABEL.au4 },
    // AU6/AU7: PSPI takes the max of the two.
    { key: "au6_7", value: Math.max(aus.au6, aus.au7), label: CUE_LABEL.au6_7 },
    // AU9/AU10: max of the two; the label names whichever is stronger.
    { key: "au9_10", value: Math.max(aus.au9, aus.au10), label: aus.au9 >= aus.au10 ? CUE_LABEL.au9 : CUE_LABEL.au10 },
    { key: "au43", value: aus.au43, label: CUE_LABEL.au43 },
    { key: "mouthStretch", value: aus.mouthStretch, label: CUE_LABEL.mouthStretch },
    { key: "jawOpen", value: aus.jawOpen, label: CUE_LABEL.jawOpen },
  ];
  const pspi = clip01(groups.reduce((s, g) => s + WEIGHTS[g.key] * g.value, 0) / FACE_FULL_SUM);
  const score = pspi * (1 - SMILE_SUPPRESSION * aus.smile);
  const smiling = aus.smile >= SMILE_HIDES_CUES_ABOVE;
  const cues = groups
    .filter((g) => g.value >= CUE_MIN && !(smiling && SMILE_LOOKALIKES.includes(g.label)))
    .sort((a, b) => WEIGHTS[b.key] * b.value - WEIGHTS[a.key] * a.value)
    .map((g) => g.label);
  return { score, aus, cues };
}

/** What is sent to the backend for the face every 2 s. */
export interface FaceSummary {
  score: number | null;
  cues: string[];
  reason?: string;
  features?: Record<string, number>;
}

/** Collects per-frame results over one send window (2 s) and summarises them. */
export class FaceWindow {
  private frames: (FaceFrame | null)[] = [];

  push(frame: FaceFrame | null): void {
    this.frames.push(frame);
  }

  get size(): number {
    return this.frames.length;
  }

  /** Summarise and clear. A brief grimace matters, so the score is the mean of the
   *  upper half of frames rather than a plain mean that would dilute it. */
  flush(): FaceSummary {
    const frames = this.frames;
    this.frames = [];
    const visible = frames.filter((f): f is FaceFrame => f !== null);
    if (frames.length === 0 || visible.length / frames.length < MIN_VISIBLE_FRACTION) {
      return { score: null, cues: [], reason: "face not visible" };
    }
    const scores = visible.map((f) => f.score).sort((a, b) => b - a);
    const top = scores.slice(0, Math.max(1, Math.ceil(scores.length / 2)));
    const score = top.reduce((s, x) => s + x, 0) / top.length;

    // Keep cues present in enough frames; most frequent first (Map keeps first-seen order for ties).
    const counts = new Map<string, number>();
    for (const f of visible) for (const c of f.cues) counts.set(c, (counts.get(c) ?? 0) + 1);
    const cues = [...counts.entries()]
      .filter(([, n]) => n / visible.length >= CUE_WINDOW_FRACTION)
      .sort((a, b) => b[1] - a[1])
      .map(([c]) => c)
      .slice(0, 4);

    const features: Record<string, number> = {};
    for (const k of Object.keys(visible[0].aus) as (keyof AUs)[]) {
      features[k] = round(visible.reduce((s, f) => s + f.aus[k], 0) / visible.length);
    }
    features.visible_fraction = round(visible.length / frames.length);
    return { score: round(score), cues, features };
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000;
