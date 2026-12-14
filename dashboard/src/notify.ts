/* Alert outputs: chime, spoken reason, system notification.
   Browsers only allow audio after a user gesture, so "Sound on" in the header
   calls unlockAudio() once; until then alerts are visual only. */
import { api, API_URL } from "./api";
import { LANGS } from "./format";
import type { Alert, Lang } from "./types";

let ctx: AudioContext | null = null;

export async function unlockAudio(): Promise<boolean> {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") await ctx.resume();
    return ctx.state === "running";
  } catch {
    return false;
  }
}

/** Soft two-note chime (no audio asset needed). Deliberately gentle: wards at night. */
export function chime(): void {
  if (!ctx || ctx.state !== "running") return;
  const t0 = ctx.currentTime;
  [659.25, 880].forEach((freq, i) => {
    const osc = ctx!.createOscillator();
    const gain = ctx!.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    const start = t0 + i * 0.22;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.22, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.9);
    osc.connect(gain).connect(ctx!.destination);
    osc.start(start);
    osc.stop(start + 1);
  });
}

/** Chrome fills the voice list asynchronously; wait briefly for it the first time. */
async function voices(): Promise<SpeechSynthesisVoice[]> {
  const now = speechSynthesis.getVoices();
  if (now.length) return now;
  return new Promise((resolve) => {
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener("voiceschanged", done, { once: true });
    window.setTimeout(done, 1000);
  });
}

function voiceFor(list: SpeechSynthesisVoice[], lang: Lang): SpeechSynthesisVoice | undefined {
  const code = LANGS.find((l) => l.code === lang)?.speech ?? "en-IN";
  return list.find((v) => v.lang === code) ?? list.find((v) => v.lang.toLowerCase().startsWith(lang));
}

export type SpokenWith = "elevenlabs" | "browser" | "browser-english" | "none";

/** Browser speech. Many devices have no Tamil/Hindi voice: reading that script with an
 *  English voice is gibberish (or silence), so we speak the English reason instead. */
async function speakWithBrowser(alert: Alert, lang: Lang): Promise<SpokenWith> {
  if (!("speechSynthesis" in window)) return "none";
  const list = await voices();
  let voice = voiceFor(list, lang);
  let spokenLang: Lang = lang;
  if (!voice && lang !== "en") {
    spokenLang = "en";
    voice = voiceFor(list, "en");
  }
  const u = new SpeechSynthesisUtterance(alert.reasons[spokenLang] ?? alert.reason);
  u.lang = LANGS.find((l) => l.code === spokenLang)?.speech ?? "en-IN";
  if (voice) u.voice = voice;
  u.rate = 0.95;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
  return spokenLang === lang ? "browser" : "browser-english";
}

/** ElevenLabs audio if the backend has it, otherwise the browser's speechSynthesis. */
export async function speakAlert(alert: Alert, lang: Lang): Promise<SpokenWith> {
  let url = alert.audio[lang] ?? null;
  if (!url) {
    try {
      url = (await api.audio(alert.id, lang)).url;
    } catch {
      url = null;
    }
  }
  if (url) {
    try {
      await new Audio(API_URL + url).play();
      return "elevenlabs";
    } catch {
      /* autoplay blocked or file missing → fall through */
    }
  }
  return speakWithBrowser(alert, lang);
}

export function notificationsSupported(): boolean {
  return "Notification" in window;
}

export async function enableNotifications(): Promise<boolean> {
  if (!notificationsSupported()) return false;
  if (Notification.permission === "granted") return true;
  return (await Notification.requestPermission()) === "granted";
}

/** Browser notification for the prototype.
 *  TODO(FCM): replace with Firebase Cloud Messaging push so phones get alerts with the tab closed. */
export function systemNotify(alert: Alert, lang: Lang): void {
  if (!notificationsSupported() || Notification.permission !== "granted") return;
  try {
    new Notification(`Bed ${alert.bed_id} · likely pain ${Math.round(alert.score)}/10`, {
      body: alert.reasons[lang] ?? alert.reason,
      tag: `silentsignal-alert-${alert.id}`,
      icon: "/favicon.svg",
    });
  } catch {
    /* some mobile browsers only allow notifications from a service worker */
  }
}
