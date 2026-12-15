/* Live ward state: one WebSocket to the backend, reduced into beds + alerts.
   Reconnects with backoff; a periodic REST refresh keeps "offline" detection honest. */
import { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { api, WS_URL } from "./api";
import type { Alert, Bed, BedStateName, Lang, WsMsg } from "./types";

export type Conn = "connecting" | "live" | "down";
const OFFLINE_AFTER_S = 30;
const SPARK_WINDOW_S = 600;

interface State {
  beds: Record<string, Bed>;
  alerts: Record<number, Alert>;
  newAlertIds: number[]; // queue consumed by the alert effects (sound / voice / notification)
}

type Action =
  | { kind: "ws"; msg: WsMsg }
  | { kind: "beds"; beds: Bed[] }
  | { kind: "alerts"; alerts: Alert[] }
  | { kind: "alert"; alert: Alert }
  | { kind: "consumed"; ids: number[] };

const initial: State = { beds: {}, alerts: {}, newAlertIds: [] };

function upsertAlert(s: State, a: Alert): State {
  const beds = { ...s.beds };
  const bed = beds[a.bed_id];
  if (bed) {
    const open = Object.values({ ...s.alerts, [a.id]: a }).filter((x) => x.bed_id === a.bed_id && x.status === "open").length;
    beds[a.bed_id] = { ...bed, open_alerts: open, last_alert_ts: Math.max(bed.last_alert_ts ?? 0, a.ts) };
  }
  return { ...s, beds, alerts: { ...s.alerts, [a.id]: a } };
}

function reducer(s: State, a: Action): State {
  switch (a.kind) {
    case "beds":
      return { ...s, beds: Object.fromEntries(a.beds.map((b) => [b.id, b])) };
    case "alerts":
      return { ...s, alerts: { ...s.alerts, ...Object.fromEntries(a.alerts.map((x) => [x.id, x])) } };
    case "alert":
      return upsertAlert(s, a.alert);
    case "consumed":
      return { ...s, newAlertIds: s.newAlertIds.filter((id) => !a.ids.includes(id)) };
    case "ws": {
      const m = a.msg;
      switch (m.type) {
        case "demo_reset":
          // A fresh reset deletes all alerts on the server; the snapshot that follows refills the beds.
          return m.fresh ? { ...s, alerts: {}, newAlertIds: [] } : s;
        case "snapshot":
          return {
            ...s,
            beds: Object.fromEntries(m.beds.map((b) => [b.id, b])),
            alerts: { ...s.alerts, ...Object.fromEntries(m.alerts.map((x) => [x.id, x])) },
          };
        case "score": {
          const bed = s.beds[m.bed_id];
          if (!bed) return s;
          const spark = bed.sparkline.filter((p) => p.ts >= m.ts - SPARK_WINDOW_S);
          if (m.score !== null) spark.push({ ts: m.ts, score: m.score });
          return {
            ...s,
            beds: {
              ...s.beds,
              [m.bed_id]: {
                ...bed,
                score: m.score,
                painad_total: m.painad.total,
                threshold: m.threshold,
                last_seen: m.ts,
                calibrating: m.calibrating,
                sparkline: spark,
                latest: m,
              },
            },
          };
        }
        case "alert": {
          const next = upsertAlert(s, m.alert);
          return s.alerts[m.alert.id] ? next : { ...next, newAlertIds: [...s.newAlertIds, m.alert.id] };
        }
        case "alert_updated":
          return upsertAlert(s, m.alert);
        case "feedback": {
          const next = upsertAlert(s, m.alert);
          const bed = next.beds[m.alert.bed_id];
          if (!bed) return next;
          return {
            ...next,
            beds: {
              ...next.beds,
              [bed.id]: {
                ...bed,
                threshold: m.threshold_after,
                threshold_offset: bed.threshold_offset + (m.threshold_after - m.threshold_before),
              },
            },
          };
        }
        case "calibration": {
          const bed = s.beds[m.bed_id];
          return bed ? { ...s, beds: { ...s.beds, [m.bed_id]: { ...bed, calibrating: m.calibrating } } } : s;
        }
        default:
          return s;
      }
    }
  }
}

/** Same colour rules as the backend (routes/beds.py): red only while an alert is open, so a
 *  card never says "Alert" when there isn't one; amber at/above min(4, alert line); else green. */
export function bedState(b: Bed, now: number): BedStateName {
  if (b.open_alerts > 0) return "red";
  if (b.last_seen === null || now - b.last_seen > OFFLINE_AFTER_S) return "offline";
  if (b.score === null) return "unknown";
  return b.score >= Math.min(4, b.threshold) ? "amber" : "green";
}

interface Ctx {
  state: State;
  conn: Conn;
  now: number;
  lang: Lang;
  setLang: (l: Lang) => void;
  dispatch: React.Dispatch<Action>;
}
const StoreCtx = createContext<Ctx | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initial);
  const [conn, setConn] = useState<Conn>("connecting");
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [lang, setLangState] = useState<Lang>(() => (localStorage.getItem("ss.lang") as Lang) || "en");
  const retry = useRef(0);

  const setLang = (l: Lang) => {
    localStorage.setItem("ss.lang", l);
    setLangState(l);
  };

  // WebSocket with exponential backoff (max 10 s).
  useEffect(() => {
    let ws: WebSocket | null = null;
    let timer: number | undefined;
    let ping: number | undefined;
    let stopped = false;

    const open = () => {
      setConn("connecting");
      ws = new WebSocket(WS_URL);
      ws.onopen = () => {
        retry.current = 0;
        setConn("live");
        ping = window.setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 20000);
      };
      ws.onmessage = (ev) => {
        try {
          dispatch({ kind: "ws", msg: JSON.parse(ev.data) as WsMsg });
        } catch {
          /* ignore malformed frame */
        }
      };
      ws.onclose = () => {
        window.clearInterval(ping);
        if (stopped) return;
        setConn("down");
        const delay = Math.min(10000, 500 * 2 ** retry.current++);
        timer = window.setTimeout(open, delay);
      };
      ws.onerror = () => ws?.close();
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearInterval(ping);
      ws?.close();
    };
  }, []);

  // Clock tick + REST refresh (recent handled alerts, offline detection).
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    const refresh = () => api.alerts().then((alerts) => dispatch({ kind: "alerts", alerts })).catch(() => {});
    refresh();
    const r = window.setInterval(refresh, 15000);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(r);
    };
  }, []);

  const value = useMemo(() => ({ state, conn, now, lang, setLang, dispatch }), [state, conn, now, lang]);
  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>;
}

export function useStore(): Ctx {
  const c = useContext(StoreCtx);
  if (!c) throw new Error("useStore outside StoreProvider");
  return c;
}

export function useBeds(): Bed[] {
  const { state } = useStore();
  return Object.values(state.beds).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export function useAlerts(): { open: Alert[]; handled: Alert[] } {
  const { state } = useStore();
  const all = Object.values(state.alerts).sort((a, b) => b.ts - a.ts);
  return { open: all.filter((a) => a.status === "open"), handled: all.filter((a) => a.status !== "open").slice(0, 6) };
}
