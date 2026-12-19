import { Info } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface InfoTooltipProps {
  content: string;
  label?: string;
  align?: 'left' | 'right' | 'center';
}

const TOOLTIP_WIDTH = 240;
const EDGE_MARGIN = 8;
const GAP = 6;

export function InfoTooltip({
  content,
  label = '说明',
  align = 'center',
}: InfoTooltipProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const hoverLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipId = useId();
  const open = hovered || focused || pinned;

  const clearLeaveTimer = () => {
    if (hoverLeaveTimer.current) {
      clearTimeout(hoverLeaveTimer.current);
      hoverLeaveTimer.current = null;
    }
  };

  const scheduleHoverClose = () => {
    clearLeaveTimer();
    hoverLeaveTimer.current = setTimeout(() => setHovered(false), 120);
  };

  const closeAll = useCallback(() => {
    clearLeaveTimer();
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }, []);

  useEffect(() => () => clearLeaveTimer(), []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const tipHeight = tooltipRef.current?.offsetHeight || 72;
    const tipWidth = Math.min(tooltipRef.current?.offsetWidth || TOOLTIP_WIDTH, window.innerWidth - EDGE_MARGIN * 2);

    let left =
      align === 'left'
        ? rect.left
        : align === 'right'
          ? rect.right - tipWidth
          : rect.left + rect.width / 2 - tipWidth / 2;
    left = Math.max(EDGE_MARGIN, Math.min(left, window.innerWidth - tipWidth - EDGE_MARGIN));

    const preferBottom = rect.top < tipHeight + GAP + EDGE_MARGIN || Boolean(trigger.closest('.mode-help'));
    const top = preferBottom
      ? Math.min(rect.bottom + GAP, window.innerHeight - tipHeight - EDGE_MARGIN)
      : Math.max(EDGE_MARGIN, rect.top - tipHeight - GAP);

    setCoords({ left, top, ready: true });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    updatePosition();
  }, [open, content, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeAll();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || tooltipRef.current?.contains(target)) return;
      closeAll();
    };
    const onReposition = () => updatePosition();
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, closeAll, updatePosition]);

  const portalRoot =
    (typeof document !== 'undefined' ? triggerRef.current?.closest('.app-shell') ?? document.body : null);

  return (
    <span
      className="relative inline-flex items-center"
      onMouseEnter={() => {
        clearLeaveTimer();
        setHovered(true);
      }}
      onMouseLeave={scheduleHoverClose}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-expanded={pinned}
        aria-describedby={open ? tooltipId : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={(e) => {
          e.stopPropagation();
          setPinned((prev) => !prev);
        }}
        className="inline-flex h-4 w-4 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
      >
        <Info className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      {open && portalRoot && createPortal(
        <span
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          onMouseEnter={() => {
            clearLeaveTimer();
            setHovered(true);
          }}
          onMouseLeave={scheduleHoverClose}
          style={{
            position: 'fixed',
            left: coords.left,
            top: coords.top,
            maxWidth: `min(${TOOLTIP_WIDTH}px, calc(100vw - ${EDGE_MARGIN * 2}px))`,
            visibility: coords.ready ? 'visible' : 'hidden',
          }}
          className="app-no-drag z-50 w-60 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--text-primary)] shadow-[var(--shadow-popover)]"
        >
          {content}
        </span>,
        portalRoot,
      )}
    </span>
  );
}
