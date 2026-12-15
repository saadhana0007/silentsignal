/* Face pain-score configuration — ALL tunable numbers live here.

   Clinical basis: the Prkachin–Solomon Pain Intensity (PSPI) scale scores pain from
   four facial action units (FACS):
       PSPI = AU4 + max(AU6, AU7) + max(AU9, AU10) + AU43
   MediaPipe's FaceLandmarker gives 52 ARKit-style "blendshapes" (0–1). We map:
     AU4  brow lowerer          → browDownLeft/Right
     AU6  cheek raiser          → cheekSquintLeft/Right
     AU7  lid tightener         → eyeSquintLeft/Right
     AU9  nose wrinkler         → noseSneerLeft/Right
     AU10 upper-lip raiser      → mouthUpperUpLeft/Right
     AU43 eyes closed           → eyeBlinkLeft/Right, only when held > 0.5 s (so blinks don't count)
   Supporting cues (not in PSPI, logged and lightly weighted): mouthStretch*, jawOpen.

   A blendshape's resting value is rarely 0, and a strong expression rarely reaches 1,
   so each one is rescaled between a resting floor and a "full expression" level. */

export interface Range {
  floor: number; // at or below this → 0 (typical neutral face)
  full: number; // at or above this → 1 (clearly expressed)
}

export const RANGES = {
  browDown: { floor: 0.08, full: 0.55 },
  cheekSquint: { floor: 0.05, full: 0.45 },
  eyeSquint: { floor: 0.12, full: 0.6 },
  noseSneer: { floor: 0.03, full: 0.4 },
  mouthUpperUp: { floor: 0.05, full: 0.5 },
  eyeBlink: { floor: 0.35, full: 0.85 },
  mouthStretch: { floor: 0.05, full: 0.5 },
  jawOpen: { floor: 0.08, full: 0.6 },
  mouthSmile: { floor: 0.25, full: 0.75 },
} satisfies Record<string, Range>;

/* Smile suppression. A genuine (Duchenne) smile raises the cheeks and narrows the eyes
   (AU6/AU7) and lifts the upper lip — the same units PSPI counts as pain — so without
   this a patient smiling at a visitor would score as a grimace. PAINAD rates a smile 0.
   A clear smile (lip-corner pull, AU12 ≈ mouthSmile*) scales the score down by up to
   this fraction and hides the cues it explains. Pain "grimace-smiles" exist, so it is
   a damping factor, not a hard zero; tune here. */
export const SMILE_SUPPRESSION = 0.9; // raised from 0.8 with FACE_FULL_SUM, so a full smile still scores < 0.15
export const SMILE_HIDES_CUES_ABOVE = 0.5;

/** Weights of each action-unit group in the 0–1 face score. Sum = 1. */
export const WEIGHTS = {
  au4: 0.3, // brow lowering — the single most pain-specific cue
  au6_7: 0.25, // orbital tightening
  au9_10: 0.2, // levator contraction
  au43: 0.15, // sustained eye closure
  mouthStretch: 0.05,
  jawOpen: 0.05,
} as const;

/** Weighted action-unit sum that counts as a full (10/10) grimace.
 *  PSPI runs 0–16 but ≥ 4 is already "strong pain", i.e. pain shows in two or three units
 *  at once, not all of them at maximum. Measured on a real laptop camera, a deliberate
 *  grimace gave a weighted sum of 0.15–0.25, which a 0–1 scale reported as only 2/10.
 *  Brows fully down + eyes fully squeezed (0.55) now reads as 10/10, a clear frown
 *  with squinting (~0.3) as about 6/10, a neutral face (~0.03) as under 1/10. */
export const FACE_FULL_SUM = 0.5;

/** A cue is reported when its intensity (0–1 after rescaling) exceeds this. */
export const CUE_MIN = 0.35;
/** Eye closure must be held at least this long to count as AU43. */
export const EYE_CLOSURE_HOLD_MS = 500;
/** Blink value (raw) above which the eyes count as closed. */
export const EYE_CLOSED_RAW = 0.5;

/** 2-second window: below this fraction of frames with a face → "face not visible". */
export const MIN_VISIBLE_FRACTION = 0.3;
/** A cue must appear in at least this fraction of visible frames in the window. */
export const CUE_WINDOW_FRACTION = 0.3;

export const CUE_LABEL = {
  au4: "brow lowering",
  au6_7: "eye squeeze",
  au9: "nose wrinkle",
  au10: "upper lip raise",
  au43: "eyes held shut",
  mouthStretch: "mouth stretch",
  jawOpen: "jaw open",
} as const;
