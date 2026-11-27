import { Component, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';

type State = { error: Error | null };

class Boundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('Page error', error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="editor-state">
        <div className="card state-card">
          <h2>Something went wrong on this page</h2>
          <p className="muted mono">{error.message}</p>
          <div className="form-actions">
            <a className="btn primary" href="/">Back to maps</a>
            <button onClick={() => location.reload()}>Reload</button>
          </div>
        </div>
      </div>
    );
  }
}

/** Without this, any error thrown while rendering or unmounting a page blanks the whole app (white page).
 *  Keyed by route, so navigating elsewhere starts clean. */
export function ErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <Boundary key={pathname}>{children}</Boundary>;
}
