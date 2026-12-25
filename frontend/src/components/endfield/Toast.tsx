import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';

interface ToastContextValue {
  toast: (msg: string, ms?: number) => void;
}

const ToastContext = createContext<ToastContextValue>({ toast: () => {} });

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({
  children,
  position = 'bottom-right',
}: {
  children: ReactNode;
  position?: 'bottom-right' | 'top-center';
}) {
  const [message, setMessage] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const toast = useCallback((msg: string, ms = 2400) => {
    setMessage(msg);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setMessage(null), ms);
  }, []);

  const posCls =
    position === 'top-center'
      ? 'top-[66px] left-1/2 -translate-x-1/2 max-w-[calc(100vw-32px)] text-center'
      : 'bottom-[68px] md:bottom-6 left-3 right-3 md:left-auto md:right-6 text-center md:text-left';

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      {message && (
        <div
          key={message}
          role="status"
          className={`ef-toast-box ef-anim-toast fixed z-[360] px-4 py-2.5 text-[13px] font-bold ${posCls}`}
        >
          {message}
        </div>
      )}
    </ToastContext.Provider>
  );
}
