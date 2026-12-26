import { useState, type InputHTMLAttributes, type ReactNode } from 'react';

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: ReactNode;
  hint?: ReactNode;
  passwordToggle?: boolean;
  optional?: boolean;
}

export function Field({
  label,
  hint,
  passwordToggle = false,
  optional = false,
  type = 'text',
  className = '',
  ...rest
}: FieldProps) {
  const [revealed, setRevealed] = useState(false);
  const actualType = passwordToggle ? (revealed ? 'text' : 'password') : type;

  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      {label && (
        <label className="text-[12.5px] font-bold text-[var(--text)] flex items-center gap-2 flex-wrap">
          <span>{label}</span>
          {optional && (
            <span className="px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-bold bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border-strong)]">
              可选
            </span>
          )}
        </label>
      )}
      <div className={passwordToggle ? 'flex gap-1.5 min-w-0' : 'min-w-0'}>
        <input
          type={actualType}
          className={`w-full min-w-0 px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13.5px] outline-none focus:border-[var(--accent-ui)] focus:bg-[var(--surface)] disabled:opacity-50 disabled:cursor-not-allowed ${className}`}
          {...rest}
        />
        {passwordToggle && (
          <button
            type="button"
            onClick={() => setRevealed(r => !r)}
            className="px-3 border border-[var(--border-strong)] bg-[var(--surface-3)] text-[var(--text-2)] text-[12px] font-bold cursor-pointer hover:text-[var(--text)] hover:border-[var(--accent-ui)] shrink-0"
          >
            {revealed ? '隐藏' : '显示'}
          </button>
        )}
      </div>
      {hint && <div className="text-[11.5px] text-[var(--text-2)] leading-snug">{hint}</div>}
    </div>
  );
}
