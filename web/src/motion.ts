import { useLayoutEffect, useRef, type RefObject } from 'react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';

gsap.registerPlugin(useGSAP);

export { gsap, useGSAP };

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Staggered page entrance for every `[data-enter]` element inside `scope`. */
export function useEnter(scope: RefObject<HTMLElement>, dependencies: unknown[] = []) {
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const els = gsap.utils.toArray<HTMLElement>('[data-enter]');
        if (!els.length) return;
        gsap.from(els, {
          y: 16,
          autoAlpha: 0,
          duration: 0.5,
          ease: 'power3.out',
          stagger: 0.045,
          clearProps: 'transform,opacity,visibility',
        });
      });
      return () => mm.revert();
    },
    { scope, dependencies },
  );
}

/** Animated number: render `<span ref={ref} />` and the hook writes the formatted value into it. */
export function useCountUp(value: number, decimals = 0) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef(0);
  const fmt = (v: number) =>
    v.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  useGSAP(
    () => {
      const el = ref.current;
      if (!el) return;
      if (prefersReducedMotion()) {
        shown.current = value;
        el.textContent = fmt(value);
        return;
      }
      const o = { v: shown.current };
      el.textContent = fmt(o.v);
      gsap.to(o, {
        v: value,
        duration: 1,
        ease: 'power2.out',
        onUpdate: () => {
          shown.current = o.v;
          el.textContent = fmt(o.v);
        },
      });
    },
    { dependencies: [value] },
  );
  return ref;
}

/** Highlight rows (`[data-id]`) that appear in a live list after the first render. */
export function useInsertAnimation(scope: RefObject<HTMLElement>, ids: string[]) {
  const seen = useRef<Set<string> | null>(null);
  const key = ids.join('|');
  useLayoutEffect(() => {
    const el = scope.current;
    if (el && seen.current && !prefersReducedMotion()) {
      ids
        .filter((id) => !seen.current!.has(id))
        .forEach((id) => {
          const row = el.querySelector(`[data-id="${CSS.escape(id)}"]`);
          if (!row) return;
          gsap.fromTo(
            row,
            { autoAlpha: 0, y: -10, backgroundColor: '#FFE7DB' },
            { autoAlpha: 1, y: 0, backgroundColor: '#FFFFFF', duration: 0.9, ease: 'power3.out', clearProps: 'all' },
          );
        });
    }
    seen.current = new Set(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
