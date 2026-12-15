import type { Alert, Bed, Lang, ShiftSummary, Timeline } from "./types";

/** Backend base URL: this page's own origin + /api, proxied by Vite to FastAPI (vite.config.ts).
 *  Works the same on the laptop, on a phone over the LAN and over HTTPS, with only one port. */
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
export const API_URL: string = pickServer(
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? `${location.origin}/api`,
);

export const WS_URL = API_URL.replace(/^http/, "ws") + "/ws/dashboard";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(API_URL + path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = (await res.json()).detail ?? detail;
    } catch {
      /* not JSON */
    }
    throw new Error(`${res.status}: ${detail}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  beds: () => req<Bed[]>("/beds"),
  bed: (id: string) => req<Bed>(`/beds/${id}`),
  alerts: (status?: string) => req<Alert[]>(`/alerts${status ? `?status=${status}` : "?limit=50"}`),
  timeline: (id: string, hours: number) => req<Timeline>(`/beds/${id}/timeline?hours=${hours}`),
  feedback: (alertId: number, action: "confirm" | "dismiss", note: string) =>
    req<{ alert: Alert; threshold_after: number }>(`/alerts/${alertId}/feedback`, {
      method: "POST",
      body: JSON.stringify({ action, note }),
    }),
  audio: (alertId: number, lang: Lang) =>
    req<{ url: string | null }>(`/alerts/${alertId}/audio?lang=${lang}`, { method: "POST" }),
  snapshot: () => req<{ beds: Bed[]; alerts: Alert[] }>("/snapshot"),
  announce: (alertId: number, client: string) =>
    req<{ speak: boolean }>(`/alerts/${alertId}/announce?client=${encodeURIComponent(client)}`, { method: "POST" }),
  shiftSummary: (id: string, lang: Lang) => req<ShiftSummary>(`/beds/${id}/shift-summary?lang=${lang}`),
};
