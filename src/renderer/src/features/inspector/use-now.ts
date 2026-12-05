import { useEffect, useState } from 'react';
import { useClock } from '@/store/app-store';

/** Re-render every second while idle (the "since" timer), every clock tick while busy. */
export function useNow(busy: boolean) {
  useClock();
  const [, set] = useState(0);
  useEffect(() => {
    if (busy) return;
    const t = setInterval(() => set((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [busy]);
  return Date.now();
}
