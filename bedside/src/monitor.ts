/* Bedside monitoring loop (framework-agnostic).

   - Face at ~12 fps and pose at ~5 fps on the same <video> (camera or demo clip).
   - Audio frames every 100 ms from the AudioEngine (mic or the clip's soundtrack).
   - Every 2 s: summarise each window → POST numbers + cue labels to the backend.
   Raw frames and audio never leave the device: nothing here serialises pixels or samples. */
import { DrawingUtils, FaceLandmarker, PoseLandmarker, type NormalizedLandmark } from "@mediapipe/tasks-vision";
import { api, type SignalsPayload, type SignalsResponse } from "./api";
import type { AudioEngine } from "./audio";
import { actionUnits, EyeClosureTracker, FaceWindow, scoreFrame, toBlendshapeMap, type FaceSummary } from "./scoring/face";
import { MotionWindow, toPoseFrame, type MotionSummary } from "./scoring/motion";
import { modelScore, predict, type PainModel } from "./scoring/painModel";
import type { VoiceLabel, VoiceSummary } from "./scoring/voice";
import { frameBrightness } from "./vision/camera";

export const SEND_INTERVAL_MS = 2000;
const FACE_FPS = 12;
const POSE_FPS = 5;
const LOW_LIGHT = 35; // mean luminance 0–255

// Upper-body connections for the overlay (shoulders, arms).
const ARM_LINKS: [number, number][] = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]];

export interface SendStatus {
  ok: boolean;
  at: number;
  error?: string;
  response?: SignalsResponse;
}

export interface LiveState {
  faceNow: number | null;
  frameCues: string[];
  faceVisible: boolean;
  voiceNow: number | null; // level above the room's noise floor (0–1)
  voiceLabel: VoiceLabel | null;
  noiseProgress: number; // 0–1 while learning the room's noise floor
  micOk: boolean;
  motionScore: number | null;
  motionCues: string[];
  poseVisible: boolean;
  poseOk: boolean;
  lightOk: boolean | null;
  fps: number;
  lastSummary: { face: FaceSummary; voice: VoiceSummary | null; motion: MotionSummary | null } | null;
  lastSend: SendStatus | null;
  sent: number;
}

type Listener = (s: LiveState) => void;

export interface MonitorSources {
  video: HTMLVideoElement;
  overlay: HTMLCanvasElement;
  face: FaceLandmarker;
  pose: PoseLandmarker | null;
  audio: AudioEngine | null;
  /** Optional trained classifier (feature flag). Replaces the face score only; cues stay rule-based. */
  painModel?: PainModel | null;
}

export class Monitor {
  private raf = 0;
  private sendTimer = 0;
  private uiTimer = 0;
  private lastFaceAt = 0;
  private lastPoseAt = 0;
  private lastVideoTime = -1;
  private frames = 0;
  private fpsSince = performance.now();
  private eye = new EyeClosureTracker();
  private faceWin = new FaceWindow();
  private motionWin = new MotionWindow();
  private inFlight = false;
  private listeners = new Set<Listener>();
  private brightCanvas = document.createElement("canvas");
  private draw: DrawingUtils | null = null;
  private faceLm: NormalizedLandmark[] | null = null;
  private poseLm: NormalizedLandmark[] | null = null;

  bedId: string;
  showMesh = true;
  state: LiveState;

  constructor(private src: MonitorSources, bedId: string) {
    this.bedId = bedId;
    const ctx = src.overlay.getContext("2d");
    if (ctx) this.draw = new DrawingUtils(ctx);
    this.state = {
      faceNow: null, frameCues: [], faceVisible: false,
      voiceNow: null, voiceLabel: null, noiseProgress: 0, micOk: Boolean(src.audio),
      motionScore: null, motionCues: [], poseVisible: false, poseOk: Boolean(src.pose),
      lightOk: null, fps: 0, lastSummary: null, lastSend: null, sent: 0,
    };
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const a = this.src.audio;
    if (a) {
      this.state.voiceNow = a.level;
      this.state.noiseProgress = a.window.floor.progress;
    }
    const snapshot = { ...this.state };
    this.listeners.forEach((fn) => fn(snapshot));
  }

  start(): void {
    this.stop();
    this.src.audio?.start();
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      this.tick();
    };
    this.raf = requestAnimationFrame(loop);
    this.sendTimer = window.setInterval(() => void this.send(), SEND_INTERVAL_MS);
    this.uiTimer = window.setInterval(() => this.emit(), 250); // UI at 4 Hz is plenty, saves battery
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    window.clearInterval(this.sendTimer);
    window.clearInterval(this.uiTimer);
    this.src.audio?.stop();
    this.clearOverlay();
  }

  private tick(): void {
    const { video } = this.src;
    if (video.readyState < 2 || video.currentTime === this.lastVideoTime) return;
    const now = performance.now();
    let drew = false;
    if (now - this.lastFaceAt >= 1000 / FACE_FPS) {
      this.lastFaceAt = now;
      this.lastVideoTime = video.currentTime;
      this.detectFace(now);
      drew = true;
    }
    if (this.src.pose && now - this.lastPoseAt >= 1000 / POSE_FPS) {
      this.lastPoseAt = now;
      this.detectPose(now);
      drew = true;
    }
    if (drew) this.redraw();
  }

  private detectFace(now: number): void {
    let result;
    try {
      result = this.src.face.detectForVideo(this.src.video, now);
    } catch (e) {
      console.warn("face detection failed on this frame", e);
      return;
    }
    this.frames++;
    if (now - this.fpsSince >= 1000) {
      this.state.fps = Math.round((this.frames * 1000) / (now - this.fpsSince));
      this.frames = 0;
      this.fpsSince = now;
    }
    const categories = result.faceBlendshapes?.[0]?.categories;
    const landmarks = result.faceLandmarks?.[0];
    if (!categories || !landmarks) {
      this.faceWin.push(null);
      this.eye.reset();
      Object.assign(this.state, { faceVisible: false, faceNow: null, frameCues: [] });
      this.faceLm = null;
      return;
    }
    const bs = toBlendshapeMap(categories);
    const rules = scoreFrame(actionUnits(bs, this.eye.update(bs, now)));
    const model = this.src.painModel;
    const frame = model ? { ...rules, score: modelScore(predict(model, bs)) } : rules;
    this.faceWin.push(frame);
    this.state.faceVisible = true;
    this.state.faceNow = this.state.faceNow === null ? frame.score : 0.6 * this.state.faceNow + 0.4 * frame.score;
    this.state.frameCues = frame.cues;
    this.faceLm = landmarks;
  }

  private detectPose(now: number): void {
    try {
      const r = this.src.pose!.detectForVideo(this.src.video, now);
      const lm = r.landmarks?.[0];
      const frame = toPoseFrame(lm, now);
      this.motionWin.push(frame);
      this.state.poseVisible = frame !== null;
      this.poseLm = lm ?? null;
    } catch (e) {
      console.warn("pose detection failed on this frame", e);
    }
  }

  private clearOverlay(): void {
    const { overlay } = this.src;
    overlay.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
  }

  private redraw(): void {
    const { video, overlay } = this.src;
    if (overlay.width !== video.videoWidth || overlay.height !== video.videoHeight) {
      overlay.width = video.videoWidth;
      overlay.height = video.videoHeight;
    }
    this.clearOverlay();
    if (!this.showMesh || !this.draw) return;
    if (this.faceLm) {
      this.draw.drawConnectors(this.faceLm, FaceLandmarker.FACE_LANDMARKS_TESSELATION, { color: "rgba(124,201,165,0.28)", lineWidth: 0.6 });
      this.draw.drawConnectors(this.faceLm, FaceLandmarker.FACE_LANDMARKS_LEFT_EYEBROW, { color: "rgba(179,164,245,0.9)", lineWidth: 1.5 });
      this.draw.drawConnectors(this.faceLm, FaceLandmarker.FACE_LANDMARKS_RIGHT_EYEBROW, { color: "rgba(179,164,245,0.9)", lineWidth: 1.5 });
    }
    if (this.poseLm) {
      const arms = ARM_LINKS.map(([start, end]) => ({ start, end }));
      this.draw.drawConnectors(this.poseLm, arms, { color: "rgba(217,178,124,0.85)", lineWidth: 3 });
      this.draw.drawLandmarks([11, 12, 13, 14, 15, 16].map((i) => this.poseLm![i]).filter((l) => (l.visibility ?? 1) > 0.5),
        { color: "rgba(217,178,124,1)", fillColor: "rgba(11,20,28,0.9)", radius: 4, lineWidth: 2 });
    }
  }

  /** Build the 2-second payload (numbers + labels only) and send it. */
  private async send(): Promise<void> {
    const face = this.faceWin.flush();
    if (this.src.painModel && face.features) face.features.trained_model = 1; // so the server knows which scorer it was
    const voice = this.src.audio ? this.src.audio.flush() : null;
    const motion = this.src.pose ? this.motionWin.flush() : null;
    const brightness = frameBrightness(this.src.video, this.brightCanvas);
    this.state.lightOk = brightness === null ? null : brightness >= LOW_LIGHT;
    this.state.lastSummary = { face, voice, motion };
    if (voice) this.state.voiceLabel = voice.label;
    if (motion) {
      this.state.motionScore = motion.score;
      this.state.motionCues = motion.cues;
    }
    if (this.inFlight) return; // never pile up requests on a slow network
    const payload: SignalsPayload = {
      bed_id: this.bedId,
      ts: Date.now() / 1000,
      face,
      ...(voice ? { voice } : {}), // signals this device can't measure are omitted; the backend renormalises
      ...(motion ? { motion } : {}),
      quality: { face_visible: face.score !== null, light_ok: this.state.lightOk ?? true },
    };
    this.inFlight = true;
    try {
      const response = await api.signals(payload);
      this.state.lastSend = { ok: true, at: Date.now(), response };
      this.state.sent++;
    } catch (e) {
      this.state.lastSend = { ok: false, at: Date.now(), error: e instanceof Error ? e.message : "network error" };
    } finally {
      this.inFlight = false;
      this.emit();
    }
  }
}
