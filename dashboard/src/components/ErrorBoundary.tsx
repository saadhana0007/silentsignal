import { Component, type ErrorInfo, type ReactNode } from "react";

/** Demo-proofing: a rendering bug in one view shows a recoverable message instead of a blank screen. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("SilentSignal view crashed", error, info.componentStack);
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="detail">
        <div className="empty">
          <strong>This view hit a problem</strong>
          Live monitoring continues in the background.{" "}
          <a href="#/" onClick={() => this.setState({ error: null })}>Back to the ward</a>
        </div>
      </main>
    );
  }
}
