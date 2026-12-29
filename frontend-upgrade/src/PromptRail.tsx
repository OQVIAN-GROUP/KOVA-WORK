import { useLayoutEffect, useRef, useState } from 'react';
import { stripContextHints } from './promptTokens';
import { runClock } from './runTranscript';

type Prompt = { id: string; prompt: string; startedAt?: number };

export default function PromptRail({ turns, current, onJump }: {
  turns: readonly Prompt[];
  current: number;
  onJump: (id: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const [preview, setPreview] = useState<{ index: number; y: number } | null>(null);
  const turn = preview && turns[preview.index];
  const time = runClock(turn?.startedAt, true);

  useLayoutEffect(() => {
    const list = track.current;
    const mark = list?.children[current] as HTMLElement | undefined;
    if (!list || !mark || list.matches(':hover, :focus-within')) return;
    list.scrollTop = mark.offsetTop - (list.clientHeight - mark.offsetHeight) / 2;
  }, [current, turns.length]);

  function show(button: HTMLButtonElement, index: number) {
    setPreview({ index, y: button.offsetTop + button.offsetHeight / 2 - (track.current?.scrollTop ?? 0) });
  }

  return <nav className="prompt-rail" aria-label="Conversation prompts" onMouseLeave={() => {
    dragging.current = false;
    const button = track.current?.querySelector<HTMLButtonElement>('button:focus-visible');
    if (button) show(button, Number(button.dataset.index));
    else setPreview(null);
  }}>
    <div className="prompt-rail-track" ref={track} onScroll={event => {
      const list = event.currentTarget;
      const button = list.querySelector<HTMLButtonElement>('button:focus-visible') ?? list.querySelector<HTMLButtonElement>('button:hover');
      if (button) show(button, Number(button.dataset.index));
      else setPreview(null);
    }}>
      {turns.map((item, index) => (
        <button key={item.id} data-index={index} type="button" aria-current={current === index ? 'location' : undefined}
          tabIndex={current === index ? 0 : -1}
          aria-label={`Prompt ${index + 1}: ${stripContextHints(item.prompt).slice(0, 180)}`}
          aria-describedby={preview?.index === index ? 'prompt-rail-preview' : undefined}
          onMouseDown={event => { dragging.current = event.button === 0; }}
          onMouseUp={() => { dragging.current = false; }}
          onMouseEnter={event => {
            show(event.currentTarget, index);
            if (dragging.current && event.buttons === 1) onJump(item.id);
          }}
          onFocus={event => show(event.currentTarget, index)}
          onBlur={() => setPreview(null)}
          onClick={() => { onJump(item.id); setPreview(null); }}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.stopPropagation(); setPreview(null); return; }
            const next = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1
              : event.key === 'Home' ? 0 : event.key === 'End' ? turns.length - 1 : null;
            if (next === null) return;
            event.preventDefault();
            const button = track.current?.children[next] as HTMLButtonElement | undefined;
            button?.focus();
          }}
        />
      ))}
    </div>
    {preview && turn && (
      <div className="prompt-rail-preview" id="prompt-rail-preview" role="tooltip"
        style={{ top: `clamp(55px, ${preview.y}px, 100% - 55px)` }}>
        <span>{stripContextHints(turn.prompt)}</span>
        {time && <time dateTime={time.dateTime}>{time.label}</time>}
      </div>
    )}
  </nav>;
}
