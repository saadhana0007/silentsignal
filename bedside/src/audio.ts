/* Web Audio analysis on the device. The microphone (or the demo video's soundtrack)
   feeds an AnalyserNode; every 100 ms one frame is turned into a few numbers.
   No audio is recorded, stored or sent anywhere. */
import { frameFeatures, VoiceWindow, type AudioFrameFeatures, type VoiceSummary } from "./scoring/voice";

const FRAME_MS = 100;
let sharedCtx: AudioContext | null = null;
const elementSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();

/** One AudioContext for the app (must be created/resumed from a user click). */
export async function audioContext(): Promise<AudioContext> {
  sharedCtx ??= new AudioContext();
  if (sharedCtx.state === "suspended") await sharedCtx.resume();
  return sharedCtx;
}

export class AudioEngine {
  readonly window = new VoiceWindow();
  private analyser: AnalyserNode;
  private buf: Float32Array<ArrayBuffer>;
  private timer = 0;
  last: AudioFrameFeatures | null = null;

  private constructor(private ctx: AudioContext, private source: AudioNode, audible: boolean) {
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0;
    this.buf = new Float32Array(this.analyser.fftSize);
    source.connect(this.analyser);
    // Demo video: let the room hear its soundtrack. Live mic: never (feedback).
    if (audible) source.connect(ctx.destination);
  }

  /** Live microphone. Browser noise suppression/AGC are turned off in camera.ts: they would erase moans. */
  static async fromStream(stream: MediaStream): Promise<AudioEngine | null> {
    if (!stream.getAudioTracks().length) return null;
    const ctx = await audioContext();
    return new AudioEngine(ctx, ctx.createMediaStreamSource(stream), false);
  }

  /** Demo video file: its soundtrack is analysed exactly like the mic. */
  static async fromMediaElement(el: HTMLMediaElement): Promise<AudioEngine> {
    const ctx = await audioContext();
    let src = elementSources.get(el);
    if (!src) {
      src = ctx.createMediaElementSource(el); // allowed only once per element, so cache it
      elementSources.set(el, src);
    }
    src.disconnect();
    return new AudioEngine(ctx, src, true);
  }

  start(): void {
    this.stop();
    this.timer = window.setInterval(() => {
      this.analyser.getFloatTimeDomainData(this.buf);
      const f = frameFeatures(this.buf, this.ctx.sampleRate, performance.now());
      this.last = f;
      this.window.push(f);
    }, FRAME_MS);
  }

  /** 0–1 level above the room's noise floor, for the live bar. */
  get level(): number {
    return this.last ? this.window.level(this.last) : 0;
  }

  flush(): VoiceSummary {
    return this.window.flush();
  }

  stop(): void {
    window.clearInterval(this.timer);
  }

  dispose(): void {
    this.stop();
    try {
      this.source.disconnect();
      this.analyser.disconnect();
    } catch {
      /* already disconnected */
    }
  }
}
