/* Backend calls. Everything goes to same-origin /api (proxied by Vite to FastAPI),
   which keeps HTTPS on the phone working. Only numbers and short text are ever sent. */

/** The SilentSignal server this page talks to.
 *  - A `?server=https://…` link sets it (and remembers it on this device), so the pages can be
 *    hosted on Vercel while the server runs on the laptop behind a tunnel. `?server=` clears it.
 *  - Otherwise: the build-time env value, else this page's own origin + /api (the Vite proxy). */
function pickServer(fallback: string): string {
  const KEY = "silentsignal.server";
  try {
    const q = new URLSearchParams(location.search).get("server");
    if (q !== null) {
      const ok = /^https?:\/\/[^\s/?#]+$/i.test(q.trim().replace(/\/$/, ""));
      if (ok) localStorage.setItem(KEY, q.trim().replace(/\/$/, ""));
      else localStorage.removeItem(KEY);
      history.replaceState(null, "", location.pathname + location.hash); // tidy the address bar
    }
    return localStorage.getItem(KEY) ?? fallback;
  } catch {
    return fallback; // private mode without storage
  }
}
export const API_BASE = pickServer(((import.meta.env.VITE_API_BASE as string | undefined) ?? "/api").replace(/\/$/, ""));

export interface BedInfo {
  id: string;
  patient: { name: string; age: number; condition: string } | null;
  calibrated: boolean;
}

export interface Painad {
  face: number;
  voice: number;
  motion: number;
  total: number;
  note: string;
}

export interface SignalsResponse {
  bed_id: string;
  ts: number;
  score: number | null;
  raw_score: number | null;
  threshold: number;
  painad: Painad;
  calibrating: boolean;
  alert_id: number | null;
}

/** The ONLY data the bedside device sends. No frames, crops or audio — see backend/schemas.py. */
export interface SignalsPayload {
  bed_id: string;
  ts: number;
  face: { score: number | null; cues: string[]; reason?: string; features?: Record<string, number> } | null;
  voice?: { score: number | null; label: "quiet" | "moaning" | "crying/shouting"; features?: Record<string, number> } | null;
  motion?: { score: number | null; cues: string[]; features?: Record<string, number> } | null;
  quality: { face_visible: boolean; light_ok: boolean };
}

async function req<T>(path: string, init?: RequestInit, timeoutMs = 4000): Promise<T> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(API_BASE + path, {
      ...init,
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
    if (!res.ok) {
      let detail = res.statusText;
      try {
        detail = (await res.json()).detail ?? detail;
      } catch {
        /* not JSON */
      }
      throw new Error(`${res.status} ${detail}`);
    }
    return (await res.json()) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

export const api = {
  beds: () => req<BedInfo[]>("/beds"),
  signals: (p: SignalsPayload) => req<SignalsResponse>("/signals", { method: "POST", body: JSON.stringify(p) }),
  calibrate: (bedId: string, action: "start" | "finish" | "cancel") =>
    req<{ calibrating: boolean; baselines?: Record<string, { mean: number; std: number; n: number }> }>(
      `/beds/${bedId}/calibrate`,
      { method: "POST", body: JSON.stringify({ action }) },
    ),
};
