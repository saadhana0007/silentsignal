/* Camera access. The stream is only ever drawn into local <video>/<canvas> elements. */

export class CameraError extends Error {
  constructor(message: string, readonly hint: string) {
    super(message);
  }
}

const VIDEO: MediaTrackConstraints = { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 30 } };
// Browser voice processing is built for calls: it would suppress exactly the moans we listen for.
const AUDIO: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/** Camera + microphone. If the mic is refused or missing, continues with video only. */
export async function openCamera(video: HTMLVideoElement): Promise<{ stream: MediaStream; micOk: boolean }> {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new CameraError(
      "The camera needs a secure connection.",
      "Open this page over HTTPS (npm run dev:https) or on localhost.",
    );
  }
  let stream: MediaStream;
  let micOk = true;
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: VIDEO, audio: AUDIO });
    } catch (e) {
      const name = (e as DOMException).name;
      if (name !== "NotAllowedError" && name !== "NotFoundError" && name !== "NotReadableError") throw e;
      stream = await navigator.mediaDevices.getUserMedia({ video: VIDEO, audio: false });
      micOk = false;
    }
  } catch (e) {
    const name = (e as DOMException).name;
    if (name === "NotAllowedError") {
      throw new CameraError("Camera permission was blocked.", "Allow the camera in the browser's site settings, then press Start again.");
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") {
      throw new CameraError("No camera was found on this device.", "Use a phone or laptop with a front camera, or demo mode.");
    }
    throw new CameraError("The camera couldn't start.", "Close other apps using the camera and try again.");
  }
  video.removeAttribute("src");
  video.srcObject = stream;
  video.muted = true; // never play the live mic back into the room
  video.loop = false;
  video.playsInline = true;
  await video.play();
  return { stream, micOk };
}

/** Demo mode: a recorded clip plays through the same <video> element MediaPipe reads. */
export async function openDemoVideo(video: HTMLVideoElement, url: string): Promise<void> {
  video.srcObject = null;
  video.src = url;
  video.loop = true;
  video.muted = false; // its soundtrack feeds the voice analyser (and the room hears it)
  video.playsInline = true;
  video.crossOrigin = "anonymous";
  try {
    await video.play();
  } catch {
    throw new CameraError("The demo video couldn't play.", "Pick an .mp4 or .webm file (H.264 or VP8/VP9 with audio).");
  }
}

export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => t.stop());
}

/** Mean brightness (0–255) of a tiny downscaled copy of the frame. Stays on the device. */
export function frameBrightness(video: HTMLVideoElement, canvas: HTMLCanvasElement): number | null {
  if (!video.videoWidth) return null;
  canvas.width = 32;
  canvas.height = 24;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, 32, 24);
  const px = ctx.getImageData(0, 0, 32, 24).data;
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
  return sum / (px.length / 4);
}
