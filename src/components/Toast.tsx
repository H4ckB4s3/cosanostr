import React from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';

export interface ToastMessage {
  id: string;
  type: 'success' | 'error' | 'info';
  text: string;
}

export const ToastContainer: React.FC<{
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (!toasts.length) return null;
  return (
    <div
      className="fixed bottom-20 md:bottom-6 right-4 z-[80] flex flex-col gap-2 max-w-sm w-[calc(100%-2rem)] pointer-events-none"
      role="status"
      aria-live="polite"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className="pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text)] shadow-lg text-sm"
        >
          {t.type === 'success' && (
            <CheckCircle2 className="w-4 h-4 text-[var(--success)] shrink-0" />
          )}
          {t.type === 'error' && (
            <AlertCircle className="w-4 h-4 text-[var(--danger)] shrink-0" />
          )}
          {t.type === 'info' && (
            <Info className="w-4 h-4 text-[var(--accent)] shrink-0" />
          )}
          <span className="flex-1 break-words">{t.text}</span>
          <button
            type="button"
            onClick={() => onDismiss(t.id)}
            className="p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            aria-label="Dismiss notification"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
};
