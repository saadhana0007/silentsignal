import { useState } from "react";
import {
  CartesianGrid, ComposedChart, Line, Area, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { clock, SIGNALS } from "../format";
import type { SignalName, Timeline } from "../types";

interface Props {
  data: Timeline;
  threshold: number;
  from: number;
  to: number;
}

const GAP_S = 20;

type Row ={ ts: number; score: number | null; face: number | null; voice: number | null; motion: number | null; label: string | null };

function Tip({ active, payload }: { active?: boolean; payload?: { payload: Row }[] }) {
  if (!active || !payload?.length) return null;
  const r = payload[0].payload;
  if (r.score === null && r.face === null && r.voice === null) return null;
  return (
    <div className="chart-tip">
      <div><b>{clock(r.ts, true)}</b></div>
      <div>Score {r.score === null ? "–" : r.score.toFixed(1)}/10</div>
      {SIGNALS.map((s) => (
        <div key={s.key} style={{ color: s.color }}>
          {s.label} {r[s.key] === null ? "not visible" : Math.round((r[s.key] as number) * 10)}
          {s.key === "voice" && r.label && r.label !== "quiet" ? ` · ${r.label}` : ""}
        </div>
      ))}
    </div>
  );
}

export function TimelineChart({ data, threshold, from, to }: Props) {
  const [show, setShow] = useState<Record<SignalName, boolean>>({ face: true, voice: true, motion: true });
  const rows: Row[] = [];
  data.points.forEach((p, i) => {
    // No readings for a while (device off / camera blocked) → break the line instead of drawing through the gap.
    const prev = data.points[i - 1];
    if (prev && p.ts - prev.ts > GAP_S) {
      rows.push({ ts: prev.ts + 1, score: null, face: null, voice: null, motion: null, label: null });
    }
    rows.push({
      ts: p.ts,
      score: p.score,
      // signals are 0–1; drawn on the 0–10 axis so they line up with the score
      face: p.face === null ? null : p.face * 10,
      voice: p.voice === null ? null : p.voice * 10,
      motion: p.motion === null ? null : p.motion * 10,
      label: p.voice_label,
    });
  });
  const span = to - from;
  const tickFmt = (t: number) => clock(t, span < 1200);

  return (
    <>
      <div className="legend" role="group" aria-label="Show signals">
        <span><i style={{ background: "var(--text)", height: 4 }} />Discomfort score</span>
        <span><i style={{ background: "var(--alarm)", height: 2 }} />Alert threshold {threshold.toFixed(1)}</span>
        {SIGNALS.map((s) => (
          <button key={s.key} aria-pressed={show[s.key]} onClick={() => setShow((v) => ({ ...v, [s.key]: !v[s.key] }))}>
            <i style={{ background: s.color }} />{s.label}
          </button>
        ))}
      </div>
      <div className="chart">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={rows} margin={{ top: 22, right: 12, bottom: 0, left: -18 }}>
            <defs>
              <linearGradient id="scoreFill" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="#e6edf2" stopOpacity={0.18} />
                <stop offset="1" stopColor="#e6edf2" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="#243a4b" vertical={false} />
            <XAxis dataKey="ts" type="number" domain={[from, to]} tickFormatter={tickFmt} stroke="#6f8596"
              tick={{ fontSize: 12, fontFamily: "IBM Plex Mono" }} tickCount={6} minTickGap={36} allowDataOverflow />
            <YAxis domain={[0, 10]} ticks={[0, 2, 4, 6, 8, 10]} stroke="#6f8596" tick={{ fontSize: 12, fontFamily: "IBM Plex Mono" }} />
            <ReferenceLine y={threshold} stroke="#f2665e" strokeDasharray="5 5" strokeOpacity={0.7} />
            {SIGNALS.map((s) => show[s.key] && (
              <Line key={s.key} dataKey={s.key} stroke={s.color} strokeWidth={1.4} strokeOpacity={0.75}
                dot={false} isAnimationActive={false} connectNulls={false} />
            ))}
            <Area dataKey="score" stroke="#e6edf2" strokeWidth={2.5} fill="url(#scoreFill)" dot={false}
              isAnimationActive={false} connectNulls={false} />
            {data.alerts.map((a) => (
              <ReferenceLine key={`a${a.id}`} x={a.ts} stroke="#f2665e" strokeWidth={2}
                label={{ value: `Alert ${Math.round(a.score)}`, position: "top", fill: "#f2665e", fontSize: 12 }} />
            ))}
            {data.actions.map((f) => (
              <ReferenceLine key={`f${f.id}`} x={f.ts} stroke={f.action === "confirm" ? "#7cc9a5" : "#9db0bf"} strokeDasharray="3 3"
                label={{ value: f.action === "confirm" ? "Confirmed" : "Dismissed", position: "insideTopRight", fill: f.action === "confirm" ? "#7cc9a5" : "#9db0bf", fontSize: 12 }} />
            ))}
            <Tooltip content={<Tip />} cursor={{ stroke: "#6f8596" }} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}
