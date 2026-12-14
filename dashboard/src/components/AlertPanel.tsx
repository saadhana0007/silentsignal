import { clock } from "../format";
import { useAlerts, useStore } from "../store";
import { AlertCard } from "./AlertCard";

export function AlertPanel() {
  const { open, handled } = useAlerts();
  const { lang } = useStore();

  return (
    <aside className="alerts" aria-label="Alerts">
      <div className="section-head">
        <h2>Alerts</h2>
        <span className="section-head__meta">{open.length ? `${open.length} need a nurse` : "none open"}</span>
      </div>

      {open.length === 0 && (
        <div className="empty">
          <strong>No open alerts</strong>
          New alerts appear here with the reason, and play a chime if sound is on.
        </div>
      )}
      {open.map((a) => <AlertCard key={a.id} alert={a} />)}

      {handled.length > 0 && (
        <details className="handled">
          <summary>Recently handled ({handled.length})</summary>
          {handled.map((a) => (
            <a key={a.id} className="handled__row" href={`#/bed/${a.bed_id}`}>
              <b>Bed {a.bed_id}</b>
              <span>{Math.round(a.score)}/10</span>
              <span>{a.status === "confirmed" ? "Confirmed" : "Dismissed"}</span>
              <span style={{ marginLeft: "auto" }}>{clock(a.ts)}</span>
              <span className="sr-only">{a.reasons[lang] ?? a.reason}</span>
            </a>
          ))}
        </details>
      )}
    </aside>
  );
}
