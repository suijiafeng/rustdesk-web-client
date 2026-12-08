import { useEffect, useRef, useState } from 'react';

export function usePwaSessionOrientation(active: boolean) {
  const orientation = typeof window !== 'undefined' &&
    window.matchMedia('(display-mode: standalone)').matches &&
    typeof window.screen.orientation?.lock === 'function' &&
    typeof window.screen.orientation.unlock === 'function'
    ? window.screen.orientation
    : null;
  const enabled = active && orientation !== null;
  const generation = useRef(0);
  const requested = useRef(false);
  const busy = useRef(false);
  const [landscape, setLandscape] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!enabled || !orientation) return;
    return () => {
      generation.current++;
      busy.current = false;
      if (requested.current) {
        try { orientation.unlock(); } catch { /* the document may no longer be active */ }
      }
      requested.current = false;
      setLandscape(false);
      setPending(false);
    };
  }, [enabled, orientation]);

  if (!enabled || !orientation) return undefined;
  return {
    landscape,
    pending,
    async toggle(): Promise<boolean | undefined> {
      if (busy.current) return;
      const ticket = ++generation.current;
      const next = !landscape;
      const previouslyRequested = requested.current;
      requested.current = true;
      busy.current = true;
      setPending(true);
      try {
        await orientation.lock(next ? 'landscape-primary' : 'portrait-primary');
        if (generation.current !== ticket) return;
        setLandscape(next);
        return true;
      } catch {
        if (generation.current !== ticket) return;
        requested.current = previouslyRequested;
        return false;
      } finally {
        if (generation.current === ticket) {
          busy.current = false;
          setPending(false);
        }
      }
    },
  };
}
