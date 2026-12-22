import { Component, useEffect, useState, type ReactNode } from "react";

/**
 * Catches a screen that fails, so the person gets a way on instead of a white page. The menu stays,
 * and opening another screen starts afresh, because `place` changes.
 */
export class Guard extends Component<{ place: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    console.error("This screen failed", error);
  }
  override componentDidUpdate(before: { place: string }) {
    if (this.state.failed && before.place !== this.props.place) this.setState({ failed: false });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="empty" role="alert">
        <h1>This screen stopped working</h1>
        <p>Everything you saved is safe. Reload the page, and if it happens again, open another screen and tell whoever runs Stockroom what you were doing.</p>
        <div className="actions">
          <button type="button" className="button button-main" onClick={() => window.location.reload()}>
            Reload
          </button>
          <a className="button" href="/invoices">
            Go to invoices
          </a>
        </div>
      </div>
    );
  }
}

/**
 * After an update, a page left open asks for parts of the old version that are gone. Vite says so,
 * and a reload brings the new version. The person chooses when, since they may be typing.
 */
export function UpdateNotice() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const show = () => setStale(true);
    window.addEventListener("vite:preloadError", show);
    return () => window.removeEventListener("vite:preloadError", show);
  }, []);
  if (!stale) return null;
  return (
    <div className="notice update-notice" role="alert">
      <p>Stockroom was updated. Save what you're typing, then reload the page.</p>
      <button type="button" className="button" onClick={() => window.location.reload()}>
        Reload
      </button>
    </div>
  );
}
