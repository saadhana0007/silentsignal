import { bedState, useBeds, useStore } from "../store";
import { AlertPanel } from "./AlertPanel";
import { BedCard } from "./BedCard";

export function WardView() {
  const beds = useBeds();
  const { now, conn } = useStore();
  const counts = { red: 0, amber: 0, green: 0, offline: 0 };
  for (const b of beds) {
    const s = bedState(b, now);
    if (s === "red" || s === "amber" || s === "green") counts[s]++;
    else counts.offline++;
  }

  return (
    <main className="ward">
      <section aria-label="Beds">
        <div className="section-head">
          <h2>Beds</h2>
          <span className="section-head__meta">{beds.length} monitored</span>
          <div className="tally" aria-label="Bed states">
            <span><i style={{ background: "var(--alarm)" }} />{counts.red} alert</span>
            <span><i style={{ background: "var(--watch)" }} />{counts.amber} watch</span>
            <span><i style={{ background: "var(--calm)" }} />{counts.green} settled</span>
            <span><i style={{ background: "var(--offline)" }} />{counts.offline} no signal</span>
          </div>
        </div>
        {beds.length === 0 ? (
          <div className="empty">
            <strong>{conn === "live" ? "No beds set up" : "Waiting for the SilentSignal server"}</strong>
            {conn === "live"
              ? "Run python -m backend.seed to add the demo ward."
              : "Start it with: uvicorn backend.main:app --host 0.0.0.0 --port 8000"}
          </div>
        ) : (
          <div className="bed-grid">
            {beds.map((b) => <BedCard key={b.id} bed={b} now={now} />)}
          </div>
        )}
      </section>
      <AlertPanel />
    </main>
  );
}
