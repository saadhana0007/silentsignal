/* Phone-as-bedside-device helpers: keep the screen on, go full screen, hold portrait.
   All best-effort: unsupported browsers simply skip them. */

let wakeLock: WakeLockSentinel | null = null;

export async function keepScreenOn(): Promise<boolean> {
  try {
    wakeLock = await navigator.wakeLock?.request("screen");
    return Boolean(wakeLock);
  } catch {
    return false;
  }
}

export function releaseScreen(): void {
  void wakeLock?.release().catch(() => {});
  wakeLock = null;
}

// The browser drops the wake lock when the tab is hidden; take it again on return.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && wakeLock?.released) void keepScreenOn();
});

export async function enterBedsideMode(): Promise<void> {
  try {
    if (!document.fullscreenElement && matchMedia("(pointer: coarse)").matches) {
      await document.documentElement.requestFullscreen({ navigationUI: "hide" });
    }
  } catch {
    /* fullscreen refused */
  }
  try {
    await (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.("portrait");
  } catch {
    /* orientation lock only works in fullscreen / installed PWA */
  }
}

/** Optional comfort line for the patient (browser voice, on the device). */
export const COMFORT_LINES = {
  en: "Hello. A nurse is coming to help you. You are safe.",
  ta: "வணக்கம். ஒரு செவிலியர் உங்களுக்கு உதவ வருகிறார். நீங்கள் பாதுகாப்பாக இருக்கிறீர்கள்.",
  hi: "नमस्ते। एक नर्स आपकी मदद के लिए आ रही हैं। आप सुरक्षित हैं।",
} as const;
export type ComfortLang = keyof typeof COMFORT_LINES;

export function playComfort(lang: ComfortLang): boolean {
  if (!("speechSynthesis" in window)) return false;
  const code = { en: "en-IN", ta: "ta-IN", hi: "hi-IN" }[lang];
  const u = new SpeechSynthesisUtterance(COMFORT_LINES[lang]);
  u.lang = code;
  u.rate = 0.85; // slow and calm
  u.pitch = 0.95;
  u.volume = 0.8;
  const voice = speechSynthesis.getVoices().find((v) => v.lang === code || v.lang.startsWith(lang));
  if (voice) u.voice = voice;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
  return true;
}
