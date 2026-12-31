import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export default function AgentSelect({ label, options, value, disabled, onChange, id }: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  id?: string;
}) {
  const uid = useId();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef({ text: '', time: 0 });
  const [cursor, setCursor] = useState<number | null>(null);
  const selected = options.findIndex(item => item.value === value);
  const open = cursor !== null && !disabled;
  const index = Math.min(cursor ?? 0, options.length - 1);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = button.current!;
    const menu = list.current!;
    function place() {
      const rect = trigger.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom;
      const up = below < Math.min(280, menu.scrollHeight + 20) && rect.top > below;
      const width = Math.min(window.innerWidth - 24, Math.max(rect.width, options.length > 4 ? 300 : 0));
      Object.assign(menu.style, {
        width: width + 'px',
        left: Math.max(12, rect.right - width) + 'px',
        maxHeight: Math.min(264, (up ? rect.top : below) - 16) + 'px',
        top: up ? 'auto' : rect.bottom + 6 + 'px',
        bottom: up ? window.innerHeight - rect.top + 6 + 'px' : 'auto',
      });
    }
    function dismiss(e: Event) {
      if (!menu.contains(e.target as Node) && !trigger.contains(e.target as Node)) setCursor(null);
    }
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', dismiss, true);
    document.addEventListener('pointerdown', dismiss, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', dismiss, true);
      document.removeEventListener('pointerdown', dismiss, true);
    };
  }, [open, options.length]);

  useLayoutEffect(() => {
    if (open) list.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [open, index]);

  function choose(i: number) {
    setCursor(null);
    if (i !== selected) onChange(options[i].value);
  }
  const text = options[selected]?.label ?? value + ' (unavailable)';
  return <>
    <label htmlFor={id ?? uid}>{label}</label>
    <button type="button" id={id ?? uid} ref={button} className="agent-select" title={text}
      role="combobox" aria-expanded={!!open} aria-controls={open ? uid + '-list' : undefined}
      aria-activedescendant={open ? uid + index : undefined} disabled={disabled}
      onBlur={() => setCursor(null)}
      onClick={e => { e.currentTarget.focus(); setCursor(open ? null : Math.max(0, selected)); }}
      onKeyDown={e => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setCursor(null);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          setCursor(open ? Math.max(0, Math.min(options.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1))) : Math.max(0, selected));
        } else if (e.key === 'Home' || e.key === 'End') {
          setCursor(e.key === 'Home' ? 0 : options.length - 1);
        } else if (open && (e.key === 'Enter' || e.key === ' ')) {
          choose(index);
        } else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) {
          const text = (e.timeStamp - search.current.time < 650 ? search.current.text : '') + e.key.toLowerCase();
          search.current = { text, time: e.timeStamp };
          const match = options.findIndex(item => item.label.toLowerCase().startsWith(text));
          if (match >= 0) setCursor(match);
        } else return;
        e.preventDefault();
      }}>
      <span>{text}</span><ChevronDown size={15} aria-hidden />
    </button>
    {open && <div ref={list} role="listbox" aria-label={label} id={uid + '-list'} className="agent-options"
      onMouseDown={e => e.preventDefault()}>
      {options.map((item, i) => <div key={item.value} role="option" id={uid + i}
        aria-selected={selected === i} data-current={i === index} onClick={() => choose(i)}>
        {item.label}{selected === i && <Check size={15} aria-hidden />}
      </div>)}
    </div>}
  </>;
}
