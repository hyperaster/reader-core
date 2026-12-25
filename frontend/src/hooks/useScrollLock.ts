import { useEffect } from 'react';

export function useScrollLock(locked: boolean) {
  useEffect(() => {
    if (!locked) return;
    document.documentElement.classList.add('ef-scroll-lock');
    return () => {
      document.documentElement.classList.remove('ef-scroll-lock');
    };
  }, [locked]);
}
