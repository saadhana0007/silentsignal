// Mirrors the backend contracts (backend/schemas.py, routes/*.py).

export type Lang = "en" | "ta" | "hi";
export type SignalName = "face" | "voice" | "motion";
export type BedStateName = "green" | "amber" | "red" | "offline" | "unknown";
export type AlertStatus = "open" | "confirmed" | "dismissed";

export interface Painad {
  face: number;
  voice: number;
  motion: number;
  total: number;
  max: number;
  note: string;
}

export interface Cue {
  signal: SignalName;
  cue: string;
  seconds: number;
}

export interface ScoreMsg {
  type: "score";
  bed_id: string;
  ts: number;
  score: number | null;
  raw_score: number | null;
  threshold: number;
  above_threshold: boolean;
  painad: Painad;
  signals: {
    face: { score: number | null; norm: number | null; cues: string[]; reason: string | null };
    voice: { score: number | null; norm: number | null; label: string | null };
    motion: { score: number | null; norm: number | null; cues: string[] };
  };
  active_cues: Cue[];
  quality: { face_visible: boolean; light_ok: boolean };
  calibrating: boolean;
}

export interface Patient {
  name: string;
  age: number;
  condition: string;
  notes: string;
}

export interface Bed {
  id: string;
  ward: string;
  patient: Patient | null;
  score: number | null;
  painad_total: number | null;
  threshold: number;
  threshold_offset: number;
  state: BedStateName;
  last_seen: number | null;
  last_alert_ts: number | null;
  open_alerts: number;
  calibrating: boolean;
  calibrated: boolean;
  baselines: Record<string, { mean: number; std: number }>;
  sparkline: { ts: number; score: number }[];
  latest: ScoreMsg | null;
}

export interface Alert {
  id: number;
  bed_id: string;
  ts: number;
  score: number;
  threshold: number;
  painad: Painad;
  cues: Cue[];
  reason: string;
  reasons: Partial<Record<Lang, string>>;
  reason_source: "template" | "gemini";
  suggested_check: string;
  audio: Partial<Record<Lang, string | null>>;
  level: "none" | "mild" | "strong";
  level_confidence: number;
  status: AlertStatus;
}

export interface TimelinePoint {
  ts: number;
  score: number | null;
  face: number | null;
  voice: number | null;
  motion: number | null;
  voice_label: string | null;
  painad: number | null;
}

export interface Timeline {
  bed_id: string;
  hours: number;
  points: TimelinePoint[];
  alerts: { id: number; ts: number; score: number; status: AlertStatus; reason: string; cues: Cue[]; painad: Painad }[];
  actions: { id: number; alert_id: number; ts: number; action: "confirm" | "dismiss"; note: string }[];
}

export interface ShiftSummary {
  bed_id: string;
  summary: string;
  source: "template" | "gemini";
  stats: {
    hours: number;
    samples: number;
    mean_score: number;
    peak_score: number;
    alerts: number;
    confirmed: number;
    dismissed: number;
    open: number;
    top_cues: string[];
    threshold: number;
  };
}

export type WsMsg =
  | { type: "snapshot"; beds: Bed[]; alerts: Alert[] }
  | ScoreMsg
  | { type: "alert"; alert: Alert }
  | { type: "alert_updated"; alert: Alert }
  | { type: "feedback"; alert: Alert; threshold_after: number; threshold_before: number }
  | { type: "calibration"; bed_id: string; calibrating: boolean }
  | { type: "demo_reset"; fresh?: boolean }
  | { type: "pong" };
