/* Vocal distress score (0–1) — heuristic, runs entirely on the device.

   Every ~100 ms we take one audio frame (2048 samples) from the Web Audio AnalyserNode
   and measure:
     • RMS level (dBFS), compared with the room's noise floor (learned in the first 30 s)
     • zero-crossing rate (ZCR): voiced sound (moan, cry) crosses zero rarely; hiss,
       rustling and fans cross it constantly
     • spectral centroid and the share of energy in 100–600 Hz, where moans sit
   Then over each 2-second window:
     • moaning  = loud-ish + voiced + low-band-dominant, in runs of ≥ 0.6 s. Speech is
                  choppy (syllables ~0.2 s), so a nurse talking rarely makes 0.6 s runs.
     • crying/shouting = much louder than the room and voiced, any pitch
     • sustained duration carries across windows (a moan lasting 10 s scores higher)
   Audio never leaves the device; only the score, label and a few numbers are sent.

   TODO(yamnet): swap `classifyWindow` for a small YAMNet TF.js/TFLite classifier
   ("Groan", "Whimper", "Crying, sobbing", "Screaming") fed the same 2-s windows, keeping
   this heuristic as the fallback when the model can't load. */

export type VoiceLabel = "quiet" | "moaning" | "crying/shouting";

export const VOICE_CONFIG = {
  noiseCalibrationS: 30,
  floorPercentile: 0.2,
  // A real phone mic in a quiet room reads about −60 dBFS. Digital silence (a muted clip,
  // a noise gate) would otherwise make any sound look tens of dB "above the room".
  minFloorDb: -65,
  // Crying/shouting must also be loud in absolute terms. Laptop/phone mics with AGC off
  // put a loud cry at about −15 to −23 dBFS; a strong moan is nearer −25 to −40.
  // (Both count as distress; this only decides moaning vs crying in PAINAD.)
  shoutMinDbfs: -23,
  loudAboveFloorDb: 8, // frame counts as "sound" above this
  shoutAboveFloorDb: 26, // crying/shouting level (a moan is typically 10–25 dB above a quiet room)
  fullExcessDb: 36, // level at which loudness maxes out
  voicedMaxZcr: 0.12, // fraction of samples changing sign
  // Hummed "mmm" moans sit around 100–400 Hz, but open-mouth "aah" moans have their first
  // formant near 700–800 Hz, so the band must reach 1 kHz or they are missed.
  moanBandHz: [80, 1000] as [number, number],
  voiceBandHz: [100, 4000] as [number, number],
  moanBandMinShare: 0.5,
  minMoanRunFrames: 6, // 6 × 100 ms = 0.6 s continuous
  labelMinFraction: 0.3, // of the window
  fullSustainS: 8,
};

export interface AudioFrameFeatures {
  t: number; // ms
  rmsDb: number;
  zcr: number;
  centroidHz: number;
  moanBandShare: number;
}

// ---------------------------------------------------------------- per-frame DSP
export function rmsDb(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  const rms = Math.sqrt(s / x.length);
  return rms > 0 ? Math.max(-120, 20 * Math.log10(rms)) : -120;
}

export function zeroCrossingRate(x: Float32Array): number {
  let n = 0;
  for (let i = 1; i < x.length; i++) if ((x[i - 1] >= 0) !== (x[i] >= 0)) n++;
  return n / (x.length - 1);
}

/** Magnitude spectrum via an in-place radix-2 FFT (length must be a power of 2). */
export function magnitudeSpectrum(x: Float32Array): Float32Array {
  const n = x.length;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  for (let i = 0; i < n; i++) re[i] = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))); // Hann window
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
        const vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
      }
    }
  }
  const mag = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
  return mag;
}

export function frameFeatures(x: Float32Array, sampleRate: number, t: number): AudioFrameFeatures {
  const mag = magnitudeSpectrum(x);
  const binHz = sampleRate / x.length;
  const [m0, m1] = VOICE_CONFIG.moanBandHz;
  const [v0, v1] = VOICE_CONFIG.voiceBandHz;
  let moanE = 0, voiceE = 0, num = 0;
  for (let i = 1; i < mag.length; i++) {
    const f = i * binHz;
    const e = mag[i] * mag[i];
    if (f >= v0 && f <= v1) {
      voiceE += e;
      num += f * e;
      if (f >= m0 && f <= m1) moanE += e;
    }
  }
  return {
    t,
    rmsDb: rmsDb(x),
    zcr: zeroCrossingRate(x),
    centroidHz: voiceE > 0 ? num / voiceE : 0,
    moanBandShare: voiceE > 0 ? moanE / voiceE : 0,
  };
}

// ---------------------------------------------------------------- noise floor
/** Learns the room's background level from the first 30 s (20th percentile of frame
 *  levels, so a cough or a door doesn't raise it), then holds it fixed. */
export class NoiseFloor {
  private levels: number[] = [];
  private startT: number | null = null;
  private lastT = 0;
  private fixed: number | null = null;

  add(f: AudioFrameFeatures): void {
    if (this.fixed !== null) return;
    this.startT ??= f.t;
    this.lastT = f.t;
    this.levels.push(f.rmsDb);
    if (f.t - this.startT >= VOICE_CONFIG.noiseCalibrationS * 1000 && this.levels.length >= 20) {
      this.fixed = this.percentile();
    }
  }

  private percentile(): number {
    const s = [...this.levels].sort((a, b) => a - b);
    return Math.max(VOICE_CONFIG.minFloorDb, s[Math.floor(s.length * VOICE_CONFIG.floorPercentile)]);
  }

  /** Current estimate (provisional until calibrated). */
  get db(): number {
    return this.fixed ?? (this.levels.length ? this.percentile() : VOICE_CONFIG.minFloorDb);
  }

  get calibrated(): boolean {
    return this.fixed !== null;
  }

  /** 0–1 through the 30-s room-noise learning period. */
  get progress(): number {
    if (this.fixed !== null) return 1;
    if (this.startT === null) return 0;
    return Math.min(0.99, (this.lastT - this.startT) / (VOICE_CONFIG.noiseCalibrationS * 1000));
  }

  reset(): void {
    this.levels = [];
    this.startT = null;
    this.fixed = null;
  }
}

// ---------------------------------------------------------------- 2-second window
export interface VoiceSummary {
  score: number | null;
  label: VoiceLabel;
  features?: Record<string, number>;
}

const clip01 = (x: number) => Math.min(1, Math.max(0, x));
const round = (x: number) => Math.round(x * 1000) / 1000;

/** Marks frames that belong to a voiced run at least `minRun` long. */
function longRuns(flags: boolean[], minRun: number): boolean[] {
  const out = new Array<boolean>(flags.length).fill(false);
  let start = -1;
  for (let i = 0; i <= flags.length; i++) {
    if (i < flags.length && flags[i]) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start >= minRun) for (let k = start; k < i; k++) out[k] = true;
      start = -1;
    }
  }
  return out;
}

export function classifyWindow(frames: AudioFrameFeatures[], floorDb: number, sustainedS: number): VoiceSummary {
  const C = VOICE_CONFIG;
  if (frames.length === 0) return { score: null, label: "quiet" };
  const voiced = frames.map((f) => f.zcr <= C.voicedMaxZcr);
  const loud = frames.map((f) => f.rmsDb >= floorDb + C.loudAboveFloorDb);
  const moanish = frames.map((f, i) => loud[i] && voiced[i] && f.moanBandShare >= C.moanBandMinShare);
  const moan = longRuns(moanish, C.minMoanRunFrames);
  const shout = frames.map((f, i) => voiced[i] && f.rmsDb >= floorDb + C.shoutAboveFloorDb && f.rmsDb >= C.shoutMinDbfs);

  const n = frames.length;
  const moanFrac = moan.filter(Boolean).length / n;
  const shoutFrac = shout.filter(Boolean).length / n;
  const distressFrac = frames.filter((_, i) => moan[i] || shout[i]).length / n;
  const loudDb = frames.filter((_, i) => moan[i] || shout[i]).map((f) => f.rmsDb);
  const excess = loudDb.length ? clip01((Math.max(...loudDb) - floorDb - C.loudAboveFloorDb) / (C.fullExcessDb - C.loudAboveFloorDb)) : 0;
  const sustain = clip01(sustainedS / C.fullSustainS);

  const label: VoiceLabel =
    shoutFrac >= C.labelMinFraction ? "crying/shouting" : moanFrac >= C.labelMinFraction ? "moaning" : "quiet";
  // Weighted: how much of the window is distress-like, how loud, how long it has gone on.
  let score = clip01(0.5 * distressFrac + 0.3 * excess * Math.min(1, distressFrac * 2) + 0.2 * sustain * (label === "quiet" ? 0 : 1));
  if (label === "quiet") score = Math.min(score, 0.25);

  return {
    score: round(score),
    label,
    features: {
      floor_db: round(floorDb),
      peak_db: round(Math.max(...frames.map((f) => f.rmsDb))),
      moan_frac: round(moanFrac),
      shout_frac: round(shoutFrac),
      centroid_hz: round(frames.reduce((s, f) => s + f.centroidHz, 0) / n),
      zcr: round(frames.reduce((s, f) => s + f.zcr, 0) / n),
      sustained_s: round(sustainedS),
    },
  };
}

/** Accumulates frames for one send window and tracks how long distress has lasted. */
export class VoiceWindow {
  private frames: AudioFrameFeatures[] = [];
  private sustainedS = 0;
  readonly floor = new NoiseFloor();

  push(f: AudioFrameFeatures): void {
    this.floor.add(f);
    this.frames.push(f);
  }

  /** Live level for the UI bar: 0–1 above the floor. */
  level(f: AudioFrameFeatures): number {
    return clip01((f.rmsDb - this.floor.db) / VOICE_CONFIG.fullExcessDb);
  }

  flush(windowS = 2): VoiceSummary {
    const frames = this.frames;
    this.frames = [];
    const first = classifyWindow(frames, this.floor.db, this.sustainedS);
    this.sustainedS = first.label === "quiet" ? 0 : this.sustainedS + windowS;
    // Re-score with the updated duration so this window counts toward "sustained".
    return first.label === "quiet" ? first : classifyWindow(frames, this.floor.db, this.sustainedS);
  }
}
