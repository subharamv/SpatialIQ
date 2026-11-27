import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useMatch } from 'react-router-dom';
import { Box, LayoutDashboard, Navigation, ScanLine, Server, Smartphone } from 'lucide-react';
import { publicUrl } from '../api';
import { HealthContext, useHealth as useContextHealth, useHealthPoll } from '../hooks/useHealth';
import { gsap, prefersReducedMotion } from '../motion';
import { QrImage } from './QrImage';
import { Logo } from './ui';

/** Portal layout: fixed left sidebar (icons below 1100px, top bar below 760px) + page outlet. */
export function AppShell() {
  const health = useHealthPoll();
  const editor = useMatch('/maps/:id');
  const narrow = useMediaQuery('(max-width: 1100px)');
  return (
    <HealthContext.Provider value={health}>
      <div className={`shell ${editor ? 'shell-editor' : ''} ${editor || narrow ? 'compact' : ''}`}>
        <Sidebar editorPath={editor?.pathname ?? null} compact={!!editor || narrow} />
        <div className="shell-main">
          <Outlet />
        </div>
      </div>
    </HealthContext.Provider>
  );
}

function useMediaQuery(query: string) {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

function Sidebar({ editorPath, compact }: { editorPath: string | null; compact: boolean }) {
  const { pathname, search } = useLocation();
  const navRef = useRef<HTMLElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const first = useRef(true);
  const health = useContextHealth();

  const place = useCallback((animate: boolean) => {
    const nav = navRef.current;
    const pill = pillRef.current;
    const on = nav?.querySelector<HTMLElement>('.nav-item.on');
    if (!nav || !pill) return;
    // Each placement replaces any running tween, so a stale target can't win after the sidebar resizes.
    gsap.killTweensOf(pill);
    if (!on) {
      gsap.to(pill, { autoAlpha: 0, duration: 0.2 });
      return;
    }
    const to = { x: on.offsetLeft, y: on.offsetTop, width: on.offsetWidth, height: on.offsetHeight, autoAlpha: 1 };
    if (!animate || prefersReducedMotion()) gsap.set(pill, to);
    else gsap.to(pill, { ...to, duration: 0.5, ease: 'power3.out' });
  }, []);

  useLayoutEffect(() => {
    place(!first.current);
    first.current = false;
  }, [pathname, search, editorPath, place]);

  // Follow the nav's real size: fires through the compact/expanded width transition and on window resizes.
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onResize = () => place(false);
    const ro = new ResizeObserver(onResize);
    ro.observe(nav);
    document.fonts?.ready.then(onResize);
    return () => ro.disconnect();
  }, [place]);

  // Fallback once the width transition has ended.
  useEffect(() => {
    const t = setTimeout(() => place(false), 350);
    return () => clearTimeout(t);
  }, [compact, place]);

  const scanUrl = `${publicUrl()}/ar?mode=scan`;
  const host = (() => {
    try {
      return new URL(health.publicUrl || location.origin).host;
    } catch {
      return location.host;
    }
  })();

  return (
    <aside className="sidebar">
      <Link to="/" className="side-brand" aria-label="SpatialIQ home">
        <Logo />
        <span className="side-brand-text">
          <b>SpatialIQ</b>
          <small>Spatial workspace</small>
        </span>
      </Link>

      <nav className="side-nav" ref={navRef} aria-label="Main">
        <span className="nav-pill" ref={pillRef} aria-hidden="true" />
        <span className="nav-label">Workspace</span>
        <Link to="/" className={`nav-item ${pathname === '/' ? 'on' : ''}`} title="Overview">
          <LayoutDashboard size={19} strokeWidth={1.8} />
          <span>Overview</span>
        </Link>
        {editorPath && (
          <Link to={editorPath} className="nav-item on" title="Map editor">
            <Box size={19} strokeWidth={1.8} />
            <span>Map editor</span>
          </Link>
        )}
        <span className="nav-label">Field</span>
        <Link to="/ar" className="nav-item" title="AR navigator">
          <Navigation size={19} strokeWidth={1.8} />
          <span>AR navigator</span>
        </Link>
        <Link to="/ar?mode=scan" className="nav-item" title="Phone scan">
          <ScanLine size={19} strokeWidth={1.8} />
          <span>Phone scan</span>
        </Link>
      </nav>

      <div className="side-foot">
        <div className={`side-card server ${health.state}`} title={`Server ${health.state}`}>
          <div className="side-card-head">
            <span className="side-ico"><Server size={16} strokeWidth={1.8} /></span>
            <span className="side-card-title">
              <b>{health.state === 'online' ? 'Server online' : health.state === 'checking' ? 'Connecting…' : 'Server unreachable'}</b>
              <small className="mono">{host}</small>
            </span>
            <span className="led" />
          </div>
          <div className="side-kv">
            <span>MultiSet VPS</span>
            <span className={`tag ${health.multiset ? 'on' : 'off'}`}>{health.multiset ? 'On' : 'Off'}</span>
          </div>
        </div>
        <div className="side-card phone" title="Scan with phone">
          <span className="side-ico"><Smartphone size={16} strokeWidth={1.8} /></span>
          <div className="side-phone-body">
            <b>Scan with phone</b>
            <small>Point an Android camera at the code</small>
          </div>
          <QrImage text={scanUrl} size={64} className="side-qr" />
        </div>
      </div>
    </aside>
  );
}

