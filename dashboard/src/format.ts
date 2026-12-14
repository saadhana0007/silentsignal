import type { BedStateName, Lang, SignalName } from "./types";

export const LANGS: { code: Lang; label: string; speech: string }[] = [
  { code: "en", label: "EN", speech: "en-IN" },
  { code: "ta", label: "தமிழ்", speech: "ta-IN" },
  { code: "hi", label: "हिन्दी", speech: "hi-IN" },
];

export const SIGNALS: { key: SignalName; label: string; color: string }[] = [
  { key: "face", label: "Face", color: "var(--face)" },
  { key: "voice", label: "Voice", color: "var(--voice)" },
  { key: "motion", label: "Motion", color: "var(--motion)" },
];

export const STATE_LABEL: Record<BedStateName, string> = {
  green: "Settled",
  amber: "Watch",
  red: "Alert",
  offline: "No signal",
  unknown: "Not measurable",
};

export function clock(ts: number, withSeconds = false): string {
  return new Date(ts * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: withSeconds ? "2-digit" : undefined,
    hour12: false,
  });
}

export function ago(ts: number | null, now: number): string {
  if (ts === null) return "never";
  const s = Math.max(0, Math.round(now - ts));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ${m % 60} min ago`;
}

export function fmtScore(x: number | null | undefined): string {
  return x === null || x === undefined ? "–" : x.toFixed(1);
}

export function fmtSeconds(s: number): string {
  return s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}
