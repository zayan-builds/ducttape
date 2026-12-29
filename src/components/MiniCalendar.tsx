import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'kubai-icons-react/line';

interface MiniCalendarProps {
  /** ISO date strings YYYY-MM-DD that have recorded transcripts */
  activeDates: Set<string>;
  selectedDate: string | null;
  onSelectDate: (iso: string | null) => void;
}

const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Minimalist macOS monthly calendar matching the reference bottom-right rail.
 * Monday-first grid, crisp tabular numerals, today highlight, and click-to-filter days.
 */
export function MiniCalendar({ activeDates, selectedDate, onSelectDate }: MiniCalendarProps) {
  const today = useMemo(() => new Date(), []);
  const todayIso = useMemo(() => toIsoDate(today), [today]);

  const [cursor, setCursor] = useState<{ year: number; month: number }>(() => ({
    year: today.getFullYear(),
    month: today.getMonth(),
  }));

  const cells = useMemo(() => {
    const first = new Date(cursor.year, cursor.month, 1);
    const startOffset = (first.getDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(cursor.year, cursor.month + 1, 0).getDate();
    const prevMonthDays = new Date(cursor.year, cursor.month, 0).getDate();

    const list: Array<{ day: number; iso: string; outside: boolean }> = [];

    for (let i = startOffset - 1; i >= 0; i--) {
      const d = new Date(cursor.year, cursor.month - 1, prevMonthDays - i);
      list.push({ day: d.getDate(), iso: toIsoDate(d), outside: true });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dt = new Date(cursor.year, cursor.month, d);
      list.push({ day: d, iso: toIsoDate(dt), outside: false });
    }
    while (list.length < 35 || (list.length > 35 && list.length < 42)) {
      const nextIdx = list.length - startOffset - daysInMonth + 1;
      const dt = new Date(cursor.year, cursor.month + 1, nextIdx);
      list.push({ day: dt.getDate(), iso: toIsoDate(dt), outside: true });
    }
    return list;
  }, [cursor]);

  const shiftMonth = (delta: number) => {
    setCursor((prev) => {
      const d = new Date(prev.year, prev.month + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
  };

  const jumpToday = () => {
    setCursor({ year: today.getFullYear(), month: today.getMonth() });
    onSelectDate(null);
  };

  return (
    <div className="mcal">
      <div className="mcal-head">
        <span className="mcal-title">
          {MONTHS[cursor.month]} {cursor.year}
        </span>
        <div className="mcal-nav">
          <button
            type="button"
            className="mcal-icon"
            aria-label="Previous month"
            onClick={() => shiftMonth(-1)}
          >
            <ChevronLeft size={13} strokeWidth={1.7} trigger="parent" />
          </button>
          <button type="button" className="mcal-today" onClick={jumpToday}>
            Today
          </button>
          <button
            type="button"
            className="mcal-icon"
            aria-label="Next month"
            onClick={() => shiftMonth(1)}
          >
            <ChevronRight size={13} strokeWidth={1.7} trigger="parent" />
          </button>
        </div>
      </div>

      <div className="mcal-wk">
        {WEEKDAYS.map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>

      <div className="mcal-grid">
        {cells.map((cell) => {
          const isToday = cell.iso === todayIso;
          const isSel = selectedDate === cell.iso;
          const hasData = activeDates.has(cell.iso);
          return (
            <button
              key={cell.iso}
              type="button"
              className={`mcal-day${cell.outside ? ' out' : ''}${isToday ? ' td' : ''}${isSel ? ' sel' : ''}${hasData ? ' has' : ''}`}
              onClick={() => onSelectDate(isSel ? null : cell.iso)}
              aria-pressed={isSel}
            >
              <span>{cell.day}</span>
              {hasData && <i className="mcal-dot" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
