/* Monitor-style trace of the last 10 minutes, threshold as a dashed line. */
interface Props {
  id: string;
  points: { ts: number; score: number }[];
  threshold: number;
  now: number;
  color: string;
  windowS?: number;
}

const W = 300;
const H = 58;
const PAD = 3;

export function Trace({ id, points, threshold, now, color, windowS = 600 }: Props) {
  const x = (ts: number) => ((ts - (now - windowS)) / windowS) * W;
  const y = (v: number) => PAD + (1 - Math.min(10, Math.max(0, v)) / 10) * (H - 2 * PAD);
  const pts = points.filter((p) => p.ts >= now - windowS);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.ts).toFixed(1)},${y(p.score).toFixed(1)}`).join("");
  const area = pts.length > 1 ? `${line}L${x(pts[pts.length - 1].ts).toFixed(1)},${H}L${x(pts[0].ts).toFixed(1)},${H}Z` : "";
  const last = pts[pts.length - 1];
  const gid = `trace-${id}`;

  return (
    <svg className="trace" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img"
      aria-label={pts.length ? `Score trend, last 10 minutes, latest ${last.score.toFixed(1)} of 10` : "No recent data"}>
      <defs>
        <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.28" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {[2.5, 5, 7.5].map((g) => (
        <line key={g} x1="0" x2={W} y1={y(g)} y2={y(g)} stroke="var(--ink-3)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      ))}
      <line x1="0" x2={W} y1={y(threshold)} y2={y(threshold)} stroke="var(--alarm)" strokeOpacity="0.55"
        strokeDasharray="4 4" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {area && <path d={area} fill={`url(#${gid})`} />}
      {line && <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      {last && <circle cx={x(last.ts)} cy={y(last.score)} r="3" fill={color} />}
    </svg>
  );
}
