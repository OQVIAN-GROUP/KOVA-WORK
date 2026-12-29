import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, Info } from 'lucide-react';
import './ComposerContextMeter.css';

type Props = {
  used: number | null;
  max: number;
  estimated: boolean;
  compacting: boolean;
  effort?: string;
  breakdown?: number[];
  effortGuidance?: string;
  usageActions?: ReactNode;
  children?: (close: () => void) => ReactNode;
};

const categories = ['Conversation', 'Files', 'Tool calls', 'Instructions'];
const colors = ['#688dff', '#3ec8ab', '#ffb254', '#c68fff'];

export default function ComposerContextMeter({ used, max, estimated, compacting, effort, breakdown, effortGuidance, usageActions, children }: Props) {
  const [view, setView] = useState<'usage' | 'effort' | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const effortTrigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const effortPanel = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const knownUsed = used !== null && Number.isFinite(used) && used >= 0 ? used : null;
  const knownMax = Number.isFinite(max) && max > 0 ? max : null;
  const overLimit = knownUsed !== null && knownMax !== null && knownUsed > knownMax;
  const pct = knownUsed !== null && knownMax !== null ? Math.round(knownUsed / knownMax * 100) : null;
  const values = categories.map((_, i) => {
    const value = breakdown?.[i];
    return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
  });
  const active = hover ?? pinned;
  const shownPct = active === null ? pct : values[active] !== null && knownMax !== null
    ? Math.round(values[active]! / knownMax * 100) : null;
  const close = () => {
    setView(null);
    setHover(null);
    setPinned(null);
    setGuidanceOpen(false);
    restoreFocus.current = (view === 'effort' ? effortTrigger : usageTrigger).current;
  };
  const toggle = (next: 'usage' | 'effort') => {
    if (view === next) close();
    else {
      setHover(null);
      setPinned(null);
      setGuidanceOpen(false);
      setView(next);
    }
  };

  useLayoutEffect(() => {
    if (!view && restoreFocus.current) {
      restoreFocus.current.focus();
      restoreFocus.current = null;
    }
  }, [view]);

  useEffect(() => {
    if (!view) return;
    (view === 'usage' ? panel : effortPanel).current?.focus({ preventScroll: true });
    function onPointerDown(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) {
        setView(null);
        setHover(null);
        setPinned(null);
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [view]);

  const dial = (large = false) => {
    let offset = 0;
    const ends = values.map(value => {
      offset += value ?? 0;
      return knownMax === null ? 0 : offset / knownMax;
    });
    const total = knownUsed === null || knownMax === null ? 0 : knownUsed / knownMax;
    return <svg className={`composer-context-meter__dial${large ? ' composer-context-meter__dial--large' : ''}`}
      viewBox="0 0 80 80" aria-hidden="true">
      {Array.from({ length: 48 }, (_, i) => {
        const midpoint = (i + 0.5) / 48;
        const segment = ends.findIndex(end => end > midpoint);
        const color = segment >= 0 ? colors[segment] : total > midpoint ? colors[0] : undefined;
        return <line key={i} x1="40" y1="3" x2="40" y2="12" transform={`rotate(${i * 7.5} 40 40)`}
          style={color ? { stroke: color, opacity: active === null || segment === active ? 1 : 0.35 } : undefined} />;
      })}
    </svg>;
  };
  const format = (n: number | null) => n === null ? '—' : n.toLocaleString();

  return (
    <div className="composer-context-meter" ref={root} data-open={view || undefined} data-over-limit={overLimit || undefined}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          setView(null);
          setHover(null);
          setPinned(null);
        }
      }}
      onKeyDown={event => {
        if (view && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      <div className="composer-context-meter__pill">
        <button type="button" className="composer-context-meter__trigger" ref={usageTrigger}
          aria-label={`Context usage: ${pct === null ? 'unavailable' : `${pct}%`}${overLimit ? ', over capacity' : ''}`}
          aria-haspopup="dialog" aria-expanded={view === 'usage'} aria-controls={view === 'usage' ? id : undefined}
          onClick={() => toggle('usage')}>
          {dial()}<span className="composer-context-meter__label">
            {compacting ? 'Compacting…' : pct === null ? 'Context' : `${pct}% used`}
          </span>
        </button>
        {effort && <button type="button" className="composer-context-meter__effort" ref={effortTrigger}
          aria-label={`Reasoning effort: ${effort}`} aria-haspopup="dialog" aria-expanded={view === 'effort'}
          aria-controls={`${id}-effort`} onClick={() => toggle('effort')}>
          ({effort}) <ChevronDown size={14} aria-hidden="true" />
        </button>}
      </div>
      {view === 'usage' && <div className="composer-context-meter__panel" data-view="usage" id={id} ref={panel} tabIndex={-1}
        role="dialog" aria-label="Context usage">
          <div className="composer-context-meter__heading">
            <span className="composer-context-meter__large-dial">{dial(true)}<strong>{shownPct === null ? '—' : `${shownPct}%`}</strong></span>
            <span className="composer-context-meter__heading-text">
              <strong>{active === null ? 'Context window' : categories[active]}</strong>
              <span title={estimated ? 'Token capacity is estimated' : undefined}>
                {active === null ? `${format(knownUsed)} / ${format(knownMax)} tokens` : `${format(values[active])} tokens`}
              </span>
            </span>
            <button type="button" className="composer-context-meter__collapse" onClick={close} aria-label="Close context usage"><ChevronUp size={14} aria-hidden="true" /></button>
          </div>
          <div className="composer-context-meter__details">
            {categories.map((name, i) => <button key={name} type="button" className="composer-context-meter__row"
              title={`${name}: ${values[i] === null ? 'breakdown unavailable' : 'estimated tokens'}`}
              aria-label={`${name}, ${values[i] === null ? 'unavailable' : `estimated ${format(values[i])} tokens`}`}
              aria-pressed={pinned === i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(i)} onBlur={() => setHover(null)}
              onClick={() => setPinned(pinned === i ? null : i)}>
              <span className="composer-context-meter__swatch" style={{ background: colors[i] }} />
              <span className="composer-context-meter__name">{name}</span>
              <span className="composer-context-meter__bar"><span style={{ background: colors[i],
                width: `${values[i] === null || knownMax === null ? 0 : Math.min(100, values[i]! / knownMax * 100)}%` }} /></span>
              <span className="composer-context-meter__count">{format(values[i])}</span>
            </button>)}
            <div className="composer-context-meter__available">
              <span>{knownUsed !== null && knownMax !== null && knownUsed > knownMax ? 'Over capacity' : 'Available'}</span>
              <span>{knownUsed === null || knownMax === null ? '—' : `${format(Math.abs(knownMax - knownUsed))} tokens`}</span>
            </div>
          </div>
          {overLimit &&
            <p className="composer-context-meter__alert" role="alert">Context window is over capacity.</p>}
          {compacting && <p className="composer-context-meter__guidance" role="status">Compacting context…</p>}
          {usageActions}
      </div>}
      {effort && <div className="composer-context-meter__panel" data-view="effort" id={`${id}-effort`} ref={effortPanel}
        tabIndex={-1} role="dialog" aria-label="Reasoning effort" aria-hidden={view !== 'effort'}>
          <div className="composer-context-meter__effort-heading"><strong>Reasoning effort</strong>
            <span className="composer-context-meter__effort-tools">
            {effortGuidance && <span className="composer-context-meter__info">
              <button type="button" aria-label="About reasoning effort" aria-describedby={`${id}-guidance`}
                aria-expanded={guidanceOpen} onClick={() => setGuidanceOpen(!guidanceOpen)}><Info size={15} /></button>
              <span id={`${id}-guidance`} role="tooltip" data-open={guidanceOpen || undefined}>{effortGuidance}</span>
            </span>}
              <button type="button" onClick={close} aria-label="Close reasoning effort"><ChevronUp size={14} /></button>
            </span>
          </div>
          {children?.(close)}
      </div>}
    </div>
  );
}
