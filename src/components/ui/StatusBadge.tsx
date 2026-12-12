interface StatusBadgeProps {
  label: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'danger' | 'active';
  dot?: boolean;
}

export function StatusBadge({
  label,
  tone = 'neutral',
  dot = false,
}: StatusBadgeProps) {
  const styles: Record<NonNullable<StatusBadgeProps['tone']>, string> = {
    neutral:
      'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
    ok: 'border-emerald-500/25 bg-[var(--tone-ok-bg)] text-[var(--tone-ok-text)]',
    warn: 'border-amber-500/25 bg-[var(--tone-warn-bg)] text-[var(--tone-warn-text)]',
    danger: 'border-rose-500/30 bg-[var(--tone-danger-bg)] text-[var(--tone-danger-text)]',
    active: 'border-[var(--accent-active)]/30 bg-[var(--accent-active-soft)] text-[var(--accent-active)]',
  };

  const dotColors: Record<NonNullable<StatusBadgeProps['tone']>, string> = {
    neutral: 'bg-[var(--text-muted)]',
    ok: 'bg-emerald-400',
    warn: 'bg-amber-400',
    danger: 'bg-rose-400',
    active: 'bg-[var(--accent-active)]',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium leading-none tabular-nums ${styles[tone]}`}
    >
      {dot && <span className={`h-1.5 w-1.5 rounded-full ${dotColors[tone]}`} />}
      {label}
    </span>
  );
}
