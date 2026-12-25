export interface OptionItem<T extends string | number> {
  value: T;
  label: string;
}

interface OptionGroupProps<T extends string | number> {
  options: OptionItem<T>[];
  value: T;
  onChange: (value: T) => void;
}

export function OptionGroup<T extends string | number>({
  options,
  value,
  onChange,
}: OptionGroupProps<T>) {
  return (
    <div className="flex flex-wrap gap-1 min-w-0 max-w-full">
      {options.map(opt => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`ef-pressable px-2.5 py-1.5 text-[12px] font-bold border whitespace-nowrap cursor-pointer ${
              active
                ? 'ef-active-accent bg-[var(--accent-ui)] border-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                : 'bg-[var(--surface)] border-[var(--border-strong)] text-[var(--text-2)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
