import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'kubai-icons-react/line';
import { stepCriticallyDamped, type SpringState } from '../lib/spring';

export interface MenuOption {
  value: string;
  label: string;
  hint?: string;
}

interface SpringMenuProps {
  options: MenuOption[];
  value?: string;
  onChange?: (value: string) => void;
  multiple?: boolean;
  values?: string[];
  onChangeValues?: (values: string[]) => void;
  exclusiveValue?: string;
  /** 2-column grid layout eliminates scrolling for long lists like Languages */
  columns?: 1 | 2;
  ariaLabel: string;
  align?: 'right' | 'left';
}

interface PopCoords {
  top: number;
  left: number;
  openUp: boolean;
}

/**
 * Studio-grade spring popover menu with:
 * - Viewport-clamped fixed portal (never clipped by modal scroll containers, never triggers scrollbars)
 * - 2D analytical critically damped hover highlight (glides smoothly in X, Y, W, H)
 * - Optional 2-column grid (zero scrollbars for Languages)
 * - Superellipse(1.4) curved surface + animated checkmarks
 */
export function SpringMenu({
  options,
  value,
  onChange,
  multiple = false,
  values = [],
  onChangeValues,
  exclusiveValue,
  columns = 1,
  ariaLabel,
  align = 'right',
}: SpringMenuProps) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [closing, setClosing] = useState(false);
  const [coords, setCoords] = useState<PopCoords>({ top: 0, left: 0, openUp: false });

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const closeTimerRef = useRef<number>(0);

  // 2D analytical springs for smooth X/Y/W/H hover pill glide
  const hlX = useRef<SpringState>({ value: 0, velocity: 0 });
  const hlY = useRef<SpringState>({ value: 0, velocity: 0 });
  const hlW = useRef<SpringState>({ value: 140, velocity: 0 });
  const hlH = useRef<SpringState>({ value: 30, velocity: 0 });
  const target = useRef({ x: 0, y: 0, w: 140, h: 30 });
  const hlVisible = useRef<boolean>(false);
  const hlRaf = useRef<number>(0);
  const hlPrev = useRef<number>(0);

  const runHighlightLoop = () => {
    if (hlRaf.current) return;
    hlPrev.current = performance.now();
    const tick = (now: number) => {
      hlRaf.current = 0;
      const dt = Math.min(0.032, Math.max(0.004, (now - hlPrev.current) / 1000));
      hlPrev.current = now;

      const t = target.current;
      const d1 = stepCriticallyDamped(hlX.current, t.x, 30, dt);
      const d2 = stepCriticallyDamped(hlY.current, t.y, 30, dt);
      const d3 = stepCriticallyDamped(hlW.current, t.w, 30, dt);
      const d4 = stepCriticallyDamped(hlH.current, t.h, 30, dt);

      const el = highlightRef.current;
      if (el) {
        el.style.transform = `translate3d(${hlX.current.value.toFixed(2)}px, ${hlY.current.value.toFixed(2)}px, 0)`;
        el.style.width = `${hlW.current.value.toFixed(2)}px`;
        el.style.height = `${hlH.current.value.toFixed(2)}px`;
        el.style.opacity = hlVisible.current ? '1' : '0';
      }
      if (!d1 || !d2 || !d3 || !d4) {
        hlRaf.current = requestAnimationFrame(tick);
      }
    };
    hlRaf.current = requestAnimationFrame(tick);
  };

  const moveHighlight = (idx: number, instant = false) => {
    const btn = itemRefs.current[idx];
    if (!btn) return;
    const next = {
      x: btn.offsetLeft,
      y: btn.offsetTop,
      w: btn.offsetWidth,
      h: btn.offsetHeight,
    };
    target.current = next;
    hlVisible.current = true;
    if (instant) {
      hlX.current = { value: next.x, velocity: 0 };
      hlY.current = { value: next.y, velocity: 0 };
      hlW.current = { value: next.w, velocity: 0 };
      hlH.current = { value: next.h, velocity: 0 };
      if (highlightRef.current) {
        highlightRef.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
        highlightRef.current.style.width = `${next.w}px`;
        highlightRef.current.style.height = `${next.h}px`;
        highlightRef.current.style.opacity = '1';
      }
      return;
    }
    runHighlightLoop();
  };

  const computeCoords = (popW: number, popH: number): PopCoords => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return { top: 12, left: 12, openUp: false };
    const pad = 12;
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = align === 'left' ? rect.left : rect.right - popW;
    left = Math.max(pad, Math.min(vw - popW - pad, left));

    const spaceBelow = vh - rect.bottom - pad;
    const spaceAbove = rect.top - pad;
    let openUp = false;
    let top = rect.bottom + gap;

    if (popH + gap <= spaceBelow) {
      openUp = false;
      top = rect.bottom + gap;
    } else if (popH + gap <= spaceAbove) {
      openUp = true;
      top = rect.top - gap - popH;
    } else {
      // Clamp cleanly inside viewport so every option stays 100% visible without scrollbars
      openUp = spaceAbove > spaceBelow;
      top = Math.max(pad, Math.min(vh - popH - pad, vh - popH - pad));
    }

    return { top: Math.round(top), left: Math.round(left), openUp };
  };

  const openMenu = () => {
    clearTimeout(closeTimerRef.current);
    const estW = columns === 2 ? 344 : 204;
    const estH = columns === 2 ? 276 : Math.min(260, options.length * 32 + 12);
    setCoords(computeCoords(estW, estH));
    setClosing(false);
    setMounted(true);
    requestAnimationFrame(() => setOpen(true));
  };

  const closeMenu = () => {
    setOpen(false);
    setClosing(true);
    clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      setMounted(false);
      setClosing(false);
      hlVisible.current = false;
    }, 105);
  };

  const toggleMenu = () => {
    if (open) closeMenu();
    else openMenu();
  };

  useEffect(() => {
    if (!mounted) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (
        rootRef.current &&
        !rootRef.current.contains(t) &&
        (!popRef.current || !popRef.current.contains(t))
      ) {
        closeMenu();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeMenu();
      }
    };
    const onResize = () => {
      if (popRef.current) {
        setCoords(computeCoords(popRef.current.offsetWidth, popRef.current.offsetHeight));
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [mounted]);

  useLayoutEffect(() => {
    if (!mounted) return;
    if (popRef.current) {
      setCoords(computeCoords(popRef.current.offsetWidth, popRef.current.offsetHeight));
    }
    const activeIdx = options.findIndex((o) =>
      multiple ? values.includes(o.value) : o.value === value,
    );
    if (activeIdx >= 0) {
      moveHighlight(activeIdx, true);
    }
    return () => cancelAnimationFrame(hlRaf.current);
  }, [mounted]);

  useEffect(() => {
    return () => {
      clearTimeout(closeTimerRef.current);
      cancelAnimationFrame(hlRaf.current);
    };
  }, []);

  const isSelected = (optVal: string) => (multiple ? values.includes(optVal) : value === optVal);

  const handleSelect = (optVal: string) => {
    if (!multiple) {
      onChange?.(optVal);
      closeMenu();
      return;
    }

    if (!onChangeValues) return;
    if (exclusiveValue && optVal === exclusiveValue) {
      onChangeValues([exclusiveValue]);
      return;
    }

    const withoutExclusive = exclusiveValue
      ? values.filter((v) => v !== exclusiveValue)
      : [...values];

    if (withoutExclusive.includes(optVal)) {
      const next = withoutExclusive.filter((v) => v !== optVal);
      if (next.length === 0 && exclusiveValue) {
        onChangeValues([exclusiveValue]);
      } else if (next.length > 0) {
        onChangeValues(next);
      }
    } else {
      onChangeValues([...withoutExclusive, optVal]);
    }
  };

  const triggerLabel = (() => {
    if (!multiple) {
      return options.find((o) => o.value === value)?.label ?? value ?? '';
    }
    if (values.length === 0) return exclusiveValue ?? 'Select';
    if (values.length === 1) {
      return options.find((o) => o.value === values[0])?.label ?? values[0];
    }
    if (values.length === 2) {
      return values
        .map((v) => options.find((o) => o.value === v)?.label ?? v)
        .join(', ');
    }
    return `${values.length} languages`;
  })();

  const popover = mounted ? (
    <div
      ref={popRef}
      className={`sp-pop sp-pop-portal${columns === 2 ? ' cols-2' : ''}${align === 'left' ? ' align-l' : ''}${coords.openUp ? ' up' : ''}${open ? ' open' : ''}${closing ? ' closing' : ''}`}
      style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
      role="listbox"
      aria-multiselectable={multiple || undefined}
      onMouseLeave={() => {
        hlVisible.current = false;
        if (highlightRef.current) highlightRef.current.style.opacity = '0';
      }}
    >
      <div className={`sp-list${columns === 2 ? ' grid-2' : ''}`} ref={listRef}>
        <div className="sp-hl" ref={highlightRef} aria-hidden="true" />
        {options.map((opt, idx) => {
          const selected = isSelected(opt.value);
          const isFullSpan = columns === 2 && exclusiveValue === opt.value;
          return (
            <button
              key={opt.value}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              role="option"
              aria-selected={selected}
              className={`sp-item${selected ? ' sel' : ''}${isFullSpan ? ' span-all' : ''}`}
              onMouseEnter={() => moveHighlight(idx)}
              onFocus={() => moveHighlight(idx)}
              onClick={() => handleSelect(opt.value)}
            >
              <span className="sp-item-main">
                <span className="sp-item-label">{opt.label}</span>
                {opt.hint && <span className="sp-item-hint">{opt.hint}</span>}
              </span>
              <span className={`sp-check${selected ? ' on' : ''}`} aria-hidden="true">
                <Check size={12.5} strokeWidth={2.2} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  ) : null;

  return (
    <div className="sp-menu-root" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`s-btn sp-trigger${open ? ' open' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggleMenu}
      >
        <span className="sp-trigger-txt">{triggerLabel}</span>
        <ChevronDown size={13} strokeWidth={1.7} className="sp-chev" />
      </button>

      {popover && createPortal(popover, document.body)}
    </div>
  );
}
