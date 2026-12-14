/* MediaPipe FaceLandmarker, loaded from local files (public/) so it works offline. */
import { FaceLandmarker, FilesetResolver, PoseLandmarker } from "@mediapipe/tasks-vision";

const WASM_PATH = `${import.meta.env.BASE_URL}mediapipe/wasm`;
const FACE_MODEL = `${import.meta.env.BASE_URL}models/face_landmarker.task`;
const POSE_MODEL = `${import.meta.env.BASE_URL}models/pose_landmarker_lite.task`;

/** PoseLandmarker (lite) for upper-body motion. Returns null if it can't load — the
 *  monitor then runs face + voice only, and the backend renormalises the weights. */
export async function createPoseLandmarker(): Promise<PoseLandmarker | null> {
  const fs = await visionFileset();
  for (const delegate of ["GPU", "CPU"] as const) {
    try {
      return await PoseLandmarker.createFromOptions(fs, {
        baseOptions: { modelAssetPath: POSE_MODEL, delegate },
        runningMode: "VIDEO",
        numPoses: 1,
      });
    } catch (e) {
      console.warn(`PoseLandmarker ${delegate} failed`, e);
    }
  }
  return null;
}

let fileset: Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>> | null = null;

async function visionFileset() {
  fileset ??= await FilesetResolver.forVisionTasks(WASM_PATH);
  return fileset;
}

/** GPU delegate first (fast on most phones); falls back to CPU if WebGL is unavailable. */
export async function createFaceLandmarker(): Promise<{ landmarker: FaceLandmarker; delegate: "GPU" | "CPU" }> {
  const fs = await visionFileset();
  for (const delegate of ["GPU", "CPU"] as const) {
    try {
      const landmarker = await FaceLandmarker.createFromOptions(fs, {
        baseOptions: { modelAssetPath: FACE_MODEL, delegate },
        runningMode: "VIDEO",
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: false,
      });
      return { landmarker, delegate };
    } catch (e) {
      if (delegate === "CPU") throw e;
      console.warn("FaceLandmarker GPU delegate failed, retrying on CPU", e);
    }
  }
  throw new Error("unreachable");
}
