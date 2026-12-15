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

/* ---------------------------------------------------------------- one voice at a time
   Several dashboard tabs in one browser used to speak every alert together, and a new alert
   started over the one still talking. Now:
   - only one tab per browser speaks automatically (Web Locks: the first tab holds the
     "speaker" lock; when it closes, the next tab takes over);
   - alerts are spoken one after another, never on top of each other; the queue keeps at most
     MAX_QUEUED and the same alert is never queued twice;
   - pressing ▶ on a card stops whatever is playing and speaks that alert now. */
const MAX_QUEUED = 2;
let speakerTab = !("locks" in navigator); // no Web Locks → behave as before
if ("locks" in navigator) {
  void navigator.locks.request("silentsignal-speaker", () => {
    speakerTab = true;
    return new Promise<void>(() => {}); // hold it for this tab's lifetime
  });
}
/** Whether this tab is the one that chimes and speaks new alerts on its own. */
export function isSpeakerTab(): boolean {
  return speakerTab;
}

let current: HTMLAudioElement | null = null;
let busy = false;
const queue: { alert: Alert; lang: Lang }[] = [];

function stopSpeaking(): void {
  if (current) {
    current.pause();
    current = null;
  }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
}

/** Resolves when the browser voice has finished (or after a safety timeout). */
function browserDone(maxMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) return resolve();
    const start = Date.now();
    const tick = () => (!speechSynthesis.speaking || Date.now() - start > maxMs ? resolve() : window.setTimeout(tick, 250));
    window.setTimeout(tick, 300);
  });
}

async function playOnce(alert: Alert, lang: Lang): Promise<SpokenWith> {
  let url = alert.audio[lang] ?? null;
  if (!url) {
    try {
      url = (await api.audio(alert.id, lang)).url;
    } catch {
      url = null;
    }
  }
  if (url) {
    const audio = new Audio(API_URL + url);
    try {
      current = audio;
      await audio.play();
      await new Promise<void>((resolve) => {
        audio.addEventListener("ended", () => resolve(), { once: true });
        audio.addEventListener("pause", () => resolve(), { once: true });
        audio.addEventListener("error", () => resolve(), { once: true });
      });
      return "elevenlabs";
    } catch {
      /* autoplay blocked or file missing → fall through */
    } finally {
      if (current === audio) current = null;
    }
  }
  const how = await speakWithBrowser(alert, lang);
  await browserDone(20_000);
  return how;
}

async function drain(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (let next = queue.shift(); next; next = queue.shift()) await playOnce(next.alert, next.lang);
  } finally {
    busy = false;
  }
}

/* Across devices and sites (a laptop on localhost and on the Wi-Fi address, a phone), the
   server picks the one dashboard that speaks each alert; the others only show it. */
const CLIENT_ID = Math.random().toString(36).slice(2, 12);
const claimed = new Set<number>();

/** Ask the server whether this dashboard speaks `alert`. An older server without the
 *  endpoint (or a network error) → speak, as before. */
export async function claimAlert(alert: Alert): Promise<boolean> {
  if (claimed.has(alert.id)) return true;
  let speak = true;
  try {
    speak = (await api.announce(alert.id, CLIENT_ID)).speak;
  } catch {
    speak = true;
  }
  if (speak) claimed.add(alert.id);
  return speak;
}

/** Whether this dashboard is the one that announced `alertId` (reminder chimes follow it). */
export function announcedHere(alertId: number): boolean {
  return claimed.has(alertId);
}

/** Queue a new alert's spoken reason (automatic announcements). */
export function announceAlert(alert: Alert, lang: Lang): void {
  if (queue.some((q) => q.alert.id === alert.id)) return;
  queue.push({ alert, lang });
  while (queue.length > MAX_QUEUED) queue.shift(); // keep the newest
  void drain();
}

/** ElevenLabs audio if the backend has it, otherwise the browser's speechSynthesis.
 *  Used by the ▶ button: interrupts anything playing and speaks this alert now. */
export async function speakAlert(alert: Alert, lang: Lang): Promise<SpokenWith> {
  queue.length = 0;
  stopSpeaking();
  return playOnce(alert, lang);
}

/** Browsers only offer notifications on HTTPS or localhost; a phone on http://192.168… gets none. */
export function notificationsSupported(): boolean {
  return "Notification" in window && window.isSecureContext;
}

export type NotifyState = "on" | "off" | "blocked" | "unsupported";

export function notifyState(wanted: boolean): NotifyState {
  if (!notificationsSupported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return wanted && Notification.permission === "granted" ? "on" : "off";
}

export async function enableNotifications(): Promise<boolean> {
  if (!notificationsSupported()) return false;
  if (Notification.permission === "granted") return true;
  return (await Notification.requestPermission()) === "granted";
}

/** The nurse's choices survive a reload (sound still needs one click per page load:
 *  browsers block audio until the user interacts). */
export const prefs = {
  get: (k: "sound" | "notify") => localStorage.getItem(`ss-${k}`) === "1",
  set: (k: "sound" | "notify", on: boolean) => localStorage.setItem(`ss-${k}`, on ? "1" : "0"),
};

/** System notification. Uses the service worker when there is one (Android Chrome only shows
 *  notifications that way, and a click can then open the bed), else the page's Notification.
 *  It stays on screen until the nurse acts (requireInteraction).
 *  TODO(FCM): Firebase push so a closed browser also gets it; the server's ntfy push covers that today. */
export async function systemNotify(alert: Alert, lang: Lang, reminder = false): Promise<void> {
  if (!notificationsSupported() || Notification.permission !== "granted") return;
  const title = `${reminder ? "Still open · " : ""}Bed ${alert.bed_id} · likely pain ${Math.round(alert.score)}/10`;
  const options: NotificationOptions & { renotify?: boolean; vibrate?: number[]; requireInteraction?: boolean } = {
    body: alert.reasons[lang] ?? alert.reason,
    tag: `silentsignal-alert-${alert.id}`, // a reminder replaces the earlier one instead of stacking
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200],
    icon: "/favicon.svg",
    data: { bed: alert.bed_id },
  };
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (reg) return void (await reg.showNotification(title, options));
    const n = new Notification(title, options);
    n.onclick = () => {
      window.focus();
      location.hash = `#/bed/${alert.bed_id}`;
      n.close();
    };
  } catch {
    /* blocked mid-session, or a browser without page notifications: the chime and card still show */
  }
}

/** Tab title shows open alerts, so a nurse sees it on a background tab. */
export function setTitleCount(open: number): void {
  document.title = open > 0 ? `(${open}) Pain alert · SilentSignal` : "SilentSignal · Ward";
}
