import { Info } from 'lucide-react';
import { useId, useState } from 'react';

interface InfoTooltipProps {
  content: string;
  label?: string;
  align?: 'left' | 'right' | 'center';
}

export function InfoTooltip({
  content,
  label = '说明',
  align = 'center',
}: InfoTooltipProps) {
  const [open, setOpen] = useState(false);
  const tooltipId = useId();

  const alignClass =
    align === 'left'
      ? 'left-0'
      : align === 'right'
        ? 'right-0'
        : 'left-1/2 -translate-x-1/2';

  return (
    <span
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={open ? tooltipId : undefined}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="inline-flex h-4 w-4 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-strong)]"
      >
        <Info className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      {open && (
        <span
          id={tooltipId}
          role="tooltip"
          className={`pointer-events-none absolute bottom-full z-50 mb-1.5 w-60 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--text-primary)] shadow-[var(--shadow-popover)] ${alignClass}`}
        >
          {content}
        </span>
      )}
    </span>
  );
}
