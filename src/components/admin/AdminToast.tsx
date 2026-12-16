import React from 'react';
import { CheckCircle2, AlertTriangle, XCircle, X } from 'lucide-react';

export type AdminToastTone = 'success' | 'error' | 'warning';

export interface AdminToastMessage {
  text: string;
  type: AdminToastTone;
}

interface AdminToastProps {
  toast: AdminToastMessage | null;
  onDismiss?: () => void;
}

/**
 * Unified admin toast notification banner:
 * - success -> green check icon
 * - error   -> red alert banner & X icon (never a green checkmark)
 * - warning -> amber warning banner & triangle icon
 */
export const AdminToast: React.FC<AdminToastProps> = ({ toast, onDismiss }) => {
  if (!toast || !toast.text) return null;

  const isError = toast.type === 'error';
  const isWarning = toast.type === 'warning';

  const containerStyle = isError
    ? 'bg-red-700 text-white border border-red-800'
    : isWarning
    ? 'bg-amber-600 text-white border border-amber-700'
    : 'bg-slate-900 text-white border border-slate-800';

  return (
    <div
      role={isError || isWarning ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      className={`fixed top-4 right-4 z-[220] max-w-md px-4 py-3 rounded-xl shadow-2xl flex items-start gap-2.5 text-sm font-medium ${containerStyle}`}
    >
      {isError ? (
        <XCircle size={18} className="text-white shrink-0 mt-0.5" />
      ) : isWarning ? (
        <AlertTriangle size={18} className="text-amber-100 shrink-0 mt-0.5" />
      ) : (
        <CheckCircle2 size={18} className="text-green-400 shrink-0 mt-0.5" />
      )}
      <span className="flex-1 leading-snug">{toast.text}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="text-white/80 hover:text-white p-0.5 rounded cursor-pointer shrink-0"
          aria-label="Close notification"
        >
          <X size={15} />
        </button>
      )}
    </div>
  );
};
