import type { CSSProperties } from 'react';

interface KpiCardProps {
  label: string;
  value: string | number;
  sub?: string;
  accentGreen?: boolean;
  valueStyle?: CSSProperties;
}

/**
 * Unified Endfield KPI Card (100% identical typography & spacing across PROTOCOL HUB & VOICE HUB)
 * Label format: "EN // 中文" (11px mono)
 * Value: 22px/24px mono tabular-nums (alternating crisp --text / --ok green)
 * Sub: 12px concise formal Chinese description
 */
export function KpiCard({
  label,
  value,
  sub,
  accentGreen = false,
  valueStyle,
}: KpiCardProps) {
  return (
    <div className="ef-kpi min-w-0 px-3.5 py-3 sm:px-4 sm:py-3.5">
      <div className="ef-mono text-[11px] font-bold tracking-[0.04em] text-[var(--text-3)] truncate">
        {label}
      </div>
      <div
        className="ef-mono tabular-nums font-extrabold tracking-[-0.02em] text-[22px] sm:text-[24px] mt-1 leading-tight"
        style={{ color: accentGreen ? 'var(--ok)' : 'var(--text)', ...valueStyle }}
      >
        {value}
      </div>
      {sub && (
        <div className="text-[12px] text-[var(--text-2)] mt-1 truncate">{sub}</div>
      )}
    </div>
  );
}
