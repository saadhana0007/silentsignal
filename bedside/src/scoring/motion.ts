/* Motion / body-language score (0–1) from MediaPipe pose landmarks (~5 fps).

   PAINAD "body language": relaxed (0) · tense, fidgeting (1) · rigid, fists, knees pulled
   up, pulling or pushing away, striking out (2). From the upper body we measure:
     • restlessness: how much each wrist/elbow moves and how irregularly (velocity mean +
       variance), per side → "restless left hand"
     • upper-body restlessness: shoulder-centre movement → "restless upper body"
     • guarding: one hand held still near the torso while the other moves → "guarding
       right arm" (protecting a painful site)
   Coordinates are normalised by shoulder width, so distance from the camera doesn't
   matter. "Left"/"right" are the PATIENT's sides (MediaPipe's anatomical labels). */

export const MOTION_CONFIG = {
  minVisibility: 0.5, // shoulders
  // Arms: MediaPipe still "guesses" off-screen or hidden wrists at visibility ~0.6 and they
  // jitter ~7% of the frame between frames on a still image. Only trust clearly seen limbs.
  minLimbVisibility: 0.8,
  minVisibleFraction: 0.3,
  restFloor: 0.25, // shoulder-widths per second: landmark jitter at rest stays below this
  restFull: 1.6, // clearly agitated movement
  stillBelow: 0.2, // a guarding hand moves less than this
  torsoBox: { halfWidth: 0.9, below: 1.6 }, // in shoulder widths, around the shoulder centre
  cueMin: 0.4,
  guardingBonus: 0.25,
};

// MediaPipe Pose landmark indices
const L_SHOULDER = 11, R_SHOULDER = 12, L_ELBOW = 13, R_ELBOW = 14, L_WRIST = 15, R_WRIST = 16;

export interface Landmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

interface Pt { x: number; y: number; ok: boolean }
export interface PoseFrame {
  t: number; // ms
  lw: Pt; rw: Pt; le: Pt; re: Pt; center: Pt; // normalised to shoulder width, centre-relative (except center)
  scale: number;
}

const clip01 = (x: number) => Math.min(1, Math.max(0, x));
const round = (x: number) => Math.round(x * 1000) / 1000;
const vis = (l?: Landmark) => Boolean(l) && (l!.visibility ?? 1) >= MOTION_CONFIG.minVisibility;

/** Normalise one pose; null if the shoulders aren't visible (can't scale). */
export function toPoseFrame(lm: Landmark[] | undefined, t: number): PoseFrame | null {
  if (!lm || !vis(lm[L_SHOULDER]) || !vis(lm[R_SHOULDER])) return null;
  const ls = lm[L_SHOULDER], rs = lm[R_SHOULDER];
  const scale = Math.hypot(ls.x - rs.x, ls.y - rs.y);
  if (scale < 0.02) return null;
  const cx = (ls.x + rs.x) / 2, cy = (ls.y + rs.y) / 2;
  const limbOk = (l?: Landmark) =>
    Boolean(l) && (l!.visibility ?? 1) >= MOTION_CONFIG.minLimbVisibility && l!.x >= 0 && l!.x <= 1 && l!.y >= 0 && l!.y <= 1;
  const rel = (l: Landmark): Pt => ({ x: (l.x - cx) / scale, y: (l.y - cy) / scale, ok: limbOk(l) });
  return {
    t,
    lw: rel(lm[L_WRIST]), rw: rel(lm[R_WRIST]), le: rel(lm[L_ELBOW]), re: rel(lm[R_ELBOW]),
    center: { x: cx / scale, y: cy / scale, ok: true },
    scale,
  };
}

/** Per-step speeds (shoulder widths / s) of one joint over the window. */
function speeds(frames: PoseFrame[], key: "lw" | "rw" | "le" | "re" | "center"): number[] {
  const out: number[] = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1][key], b = frames[i][key];
    const dt = (frames[i].t - frames[i - 1].t) / 1000;
    if (a.ok && b.ok && dt > 0 && dt < 1.5) out.push(Math.hypot(b.x - a.x, b.y - a.y) / dt);
  }
  return out;
}

const mean = (v: number[]) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0);
const std = (v: number[]) => {
  const m = mean(v);
  return v.length > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1)) : 0;
};

/** Activity of one arm: wrist speed + its variability (irregular fidgeting) + half the elbow. */
function armActivity(frames: PoseFrame[], wrist: "lw" | "rw", elbow: "le" | "re"): { activity: number; wristSpeed: number; seen: boolean } {
  const w = speeds(frames, wrist);
  const e = speeds(frames, elbow);
  return { activity: mean(w) + 0.5 * std(w) + 0.5 * mean(e), wristSpeed: mean(w), seen: w.length >= 2 };
}

function nearTorso(frames: PoseFrame[], wrist: "lw" | "rw"): boolean {
  const pts = frames.map((f) => f[wrist]).filter((p) => p.ok);
  if (pts.length < 2) return false;
  const { halfWidth, below } = MOTION_CONFIG.torsoBox;
  const inside = pts.filter((p) => Math.abs(p.x) <= halfWidth && p.y >= -0.2 && p.y <= below);
  return inside.length / pts.length >= 0.7;
}

export interface MotionSummary {
  score: number | null;
  cues: string[];
  features?: Record<string, number>;
}

export function summariseMotion(frames: (PoseFrame | null)[]): MotionSummary {
  const C = MOTION_CONFIG;
  const seen = frames.filter((f): f is PoseFrame => f !== null);
  if (!frames.length || seen.length / frames.length < C.minVisibleFraction || seen.length < 3) {
    return { score: null, cues: [] };
  }
  const level = (a: number) => clip01((a - C.restFloor) / (C.restFull - C.restFloor));
  const left = armActivity(seen, "lw", "le");
  const right = armActivity(seen, "rw", "re");
  const body = mean(speeds(seen, "center"));
  const L = left.seen ? level(left.activity) : 0;
  const R = right.seen ? level(right.activity) : 0;
  const U = level(body * 1.5); // the trunk moves less than hands; weight it up

  // Guarding: one hand still against the torso while the other side is active.
  const guardLeft = left.seen && left.wristSpeed < C.stillBelow && nearTorso(seen, "lw") && R >= C.cueMin;
  const guardRight = right.seen && right.wristSpeed < C.stillBelow && nearTorso(seen, "rw") && L >= C.cueMin;

  const score = clip01(0.7 * Math.max(L, R) + 0.3 * U + (guardLeft || guardRight ? C.guardingBonus : 0));
  const cues: [string, number][] = [];
  if (L >= C.cueMin) cues.push(["restless left hand", L]);
  if (R >= C.cueMin) cues.push(["restless right hand", R]);
  if (U >= C.cueMin) cues.push(["restless upper body", U]);
  if (guardLeft) cues.push(["guarding left arm", 1]);
  if (guardRight) cues.push(["guarding right arm", 1]);

  return {
    score: round(score),
    cues: cues.sort((a, b) => b[1] - a[1]).map(([c]) => c).slice(0, 3),
    features: {
      left_activity: round(left.activity), right_activity: round(right.activity), body_speed: round(body),
      visible_fraction: round(seen.length / frames.length),
    },
  };
}

export class MotionWindow {
  private frames: (PoseFrame | null)[] = [];
  private lastFrame: PoseFrame | null = null;

  push(f: PoseFrame | null): void {
    this.frames.push(f);
  }

  /** Keep the last frame across windows so the first step of the next window has a velocity. */
  flush(): MotionSummary {
    const frames = this.lastFrame ? [this.lastFrame, ...this.frames] : this.frames;
    const lastSeen = [...this.frames].reverse().find((f) => f !== null) ?? null;
    this.frames = [];
    this.lastFrame = lastSeen;
    return summariseMotion(frames);
  }
}
