import { lazy, Suspense, useEffect, useState } from "react";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Header } from "./components/Header";
import { WardView } from "./components/WardView";
import { StoreProvider } from "./store";

// Charts are only needed on the bed page — keep the ward view's first load small.
const BedDetail = lazy(() => import("./components/BedDetail").then((m) => ({ default: m.BedDetail })));

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => {
      setHash(location.hash);
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

export default function App() {
  const hash = useHashRoute();
  const bedMatch = hash.match(/^#\/bed\/([\w-]+)/);

  return (
    <StoreProvider>
      <div className="shell">
        <Header />
        <ErrorBoundary resetKey={hash}>
          {bedMatch ? (
            <Suspense fallback={<main className="detail"><p className="muted">Loading bed…</p></main>}>
              <BedDetail bedId={bedMatch[1]} />
            </Suspense>
          ) : (
            <WardView />
          )}
        </ErrorBoundary>
        <footer className="footer">
          <span><strong>Decision support only.</strong> Video stays on the bedside device.</span>
          <span>Scores are relative to each patient's baseline · PAINAD is partial (3 of 5 items)</span>
        </footer>
      </div>
    </StoreProvider>
  );
}
