import { createContext, useContext, useEffect, useState } from 'react';

export interface Health {
  state: 'checking' | 'online' | 'offline';
  multiset: boolean;
  publicUrl: string;
  checkedAt: number | null;
}

const INITIAL: Health = { state: 'checking', multiset: false, publicUrl: '', checkedAt: null };

/** Poll `/api/health` (server reachability + MultiSet VPS availability). */
export function useHealthPoll(intervalMs = 15000): Health {
  const [health, setHealth] = useState<Health>(INITIAL);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 6000);
      try {
        const r = await fetch('/api/health', { signal: ctl.signal });
        const j = await r.json();
        if (alive)
          setHealth({
            state: r.ok && j.ok ? 'online' : 'offline',
            multiset: !!j.multiset,
            publicUrl: j.public_url ?? '',
            checkedAt: Date.now(),
          });
      } catch {
        if (alive) setHealth((h) => ({ ...h, state: 'offline', checkedAt: Date.now() }));
      } finally {
        clearTimeout(timer);
      }
    };
    check();
    const t = setInterval(check, intervalMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [intervalMs]);
  return health;
}

export const HealthContext = createContext<Health>(INITIAL);
export const useHealth = () => useContext(HealthContext);
