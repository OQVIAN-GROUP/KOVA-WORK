import { useEffect, useRef, useState } from 'react';
import { removeImageBackground } from './removeImageBackground';
import './image-attachment-editor.css';

export type AttachmentImage = { mediaType: string; dataBase64: string };
type Tool = 'markup' | 'comment' | 'background' | 'erase' | 'resize';

const tools: { key: Tool; label: string; icon: string }[] = [
  { key: 'markup', label: 'Markup', icon: '✎' },
  { key: 'comment', label: 'Comment', icon: 'T' },
  { key: 'background', label: 'Remove BG', icon: '◩' },
  { key: 'erase', label: 'Erase', icon: '◇' },
  { key: 'resize', label: 'Resize', icon: '⤢' },
];

export default function ImageAttachmentEditor({ image, name, onCancel, onApply }: {
  image: AttachmentImage; name: string; onCancel: () => void; onApply: (image: AttachmentImage) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const history = useRef<ImageData[]>([]);
  const drawing = useRef(false);
  const keyboardPoint = useRef({ x: 0.5, y: 0.5 });
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [collapsed, setCollapsed] = useState(false);
  const [tool, setTool] = useState<Tool>('markup');
  const [comment, setComment] = useState('');
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [undoCount, setUndoCount] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const source = new Image();
    source.onload = () => {
      const target = canvas.current;
      if (!target) return;
      if (source.naturalWidth > 8192 || source.naturalHeight > 8192 || source.naturalWidth * source.naturalHeight > 16777216) {
        setError('This image is too large to edit. Choose an image up to 8192 pixels and 16 megapixels.');
        return;
      }
      target.width = source.naturalWidth;
      target.height = source.naturalHeight;
      target.getContext('2d')?.drawImage(source, 0, 0);
      setWidth(target.width);
      setHeight(target.height);
      setReady(true);
    };
    source.onerror = () => setError('This image could not be opened.');
    source.src = `data:${image.mediaType};base64,${image.dataBase64}`;
    return () => { source.onload = null; source.onerror = null; element?.close(); };
  }, [image]);

  function snapshot() {
    const target = canvas.current;
    const context = target?.getContext('2d');
    if (!target || !context) return;
    history.current.push(context.getImageData(0, 0, target.width, target.height));
    if (history.current.length > 5) history.current.shift();
    setUndoCount(history.current.length);
  }

  function undo() {
    const previous = history.current.pop();
    const target = canvas.current;
    if (!previous || !target) return;
    target.width = previous.width;
    target.height = previous.height;
    target.getContext('2d')?.putImageData(previous, 0, 0);
    setWidth(target.width);
    setHeight(target.height);
    setUndoCount(history.current.length);
  }

  function selectTool(next: Tool) {
    if (next === 'background') {
      const target = canvas.current;
      const context = target?.getContext('2d');
      if (!target || !context) return;
      try {
        const pixels = context.getImageData(0, 0, target.width, target.height);
        removeImageBackground(pixels);
        snapshot();
        context.putImageData(pixels, 0, 0);
        setError('');
      } catch (error) {
        setError(error instanceof Error ? error.message : 'Could not remove the background.');
        return;
      }
    } else {
      setError('');
    }
    setTool(next);
  }

  function resize() {
    const target = canvas.current;
    if (!target || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16777216) {
      setError('Choose valid dimensions up to 8192 pixels and 16 megapixels.');
      return;
    }
    const copy = document.createElement('canvas');
    copy.width = target.width;
    copy.height = target.height;
    copy.getContext('2d')?.drawImage(target, 0, 0);
    snapshot();
    target.width = width;
    target.height = height;
    target.getContext('2d')?.drawImage(copy, 0, 0, width, height);
    setError('');
    setTool('markup');
  }

  function point(event: React.PointerEvent<HTMLCanvasElement>) {
    const target = event.currentTarget;
    const rect = target.getBoundingClientRect();
    return { x: (event.clientX - rect.left) * target.width / rect.width,
      y: (event.clientY - rect.top) * target.height / rect.height };
  }

  function start(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!ready || event.button !== 0 || !['markup', 'erase', 'comment'].includes(tool)) return;
    const context = event.currentTarget.getContext('2d');
    if (!context) return;
    const p = point(event);
    if (tool === 'comment') {
      if (!comment.trim()) return;
      snapshot();
      context.font = `${Math.max(16, event.currentTarget.width / 30)}px sans-serif`;
      context.fillStyle = '#ff4545';
      context.fillText(comment.trim(), p.x, p.y);
      setComment('');
      return;
    }
    snapshot();
    drawing.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    context.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    context.strokeStyle = '#ff4545';
    context.lineWidth = Math.max(4, event.currentTarget.width / (tool === 'erase' ? 35 : 180));
    context.lineCap = 'round';
    context.beginPath();
    context.moveTo(p.x, p.y);
    context.lineTo(p.x + 0.01, p.y);
    context.stroke();
  }

  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const context = event.currentTarget.getContext('2d');
    if (!context) return;
    const p = point(event);
    context.lineTo(p.x, p.y);
    context.stroke();
  }

  function stop(event: React.PointerEvent<HTMLCanvasElement>) {
    drawing.current = false;
    const context = event.currentTarget.getContext('2d');
    if (context) context.globalCompositeOperation = 'source-over';
  }

  function canvasKey(event: React.KeyboardEvent<HTMLCanvasElement>) {
    const offsets: Record<string, [number, number]> = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, -0.02], ArrowDown: [0, 0.02] };
    const offset = offsets[event.key];
    if (offset) {
      event.preventDefault();
      const p = keyboardPoint.current;
      keyboardPoint.current = { x: Math.max(0, Math.min(1, p.x + offset[0])), y: Math.max(0, Math.min(1, p.y + offset[1])) };
      return;
    }
    if (event.key !== 'Enter' || !ready || !['markup', 'erase', 'comment'].includes(tool)) return;
    if (tool === 'comment' && !comment.trim()) return;
    event.preventDefault();
    const target = event.currentTarget;
    const context = target.getContext('2d');
    if (!context) return;
    snapshot();
    const x = keyboardPoint.current.x * target.width;
    const y = keyboardPoint.current.y * target.height;
    if (tool === 'comment') {
      context.font = `${Math.max(16, target.width / 30)}px sans-serif`;
      context.fillStyle = '#ff4545';
      context.fillText(comment.trim(), x, y);
      setComment('');
    } else {
      context.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
      context.fillStyle = '#ff4545';
      context.beginPath();
      context.arc(x, y, Math.max(2, target.width / (tool === 'erase' ? 70 : 360)), 0, Math.PI * 2);
      context.fill();
      context.globalCompositeOperation = 'source-over';
    }
  }

  function apply() {
    const data = canvas.current?.toDataURL('image/png');
    if (!data?.startsWith('data:image/png;base64,')) { setError('Could not export this image.'); return; }
    const dataBase64 = data.slice(data.indexOf(',') + 1);
    if (dataBase64.length * 3 / 4 > 10 * 1024 * 1024) {
      setError('The edited image exceeds 10 MB. Resize it before applying.');
      return;
    }
    onApply({ mediaType: 'image/png', dataBase64 });
  }

  return <dialog ref={dialog} className="image-editor" aria-label="Edit image" onCancel={event => { event.preventDefault(); onCancel(); }}>
    <div className="image-editor__header"><strong>Edit image</strong><span>{name}</span></div>
    <div className="image-editor__stage">
      <canvas ref={canvas} onPointerDown={start} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop}
        tabIndex={0} onKeyDown={canvasKey}
        aria-label="Image preview. Use arrow keys to move the edit position and Enter to apply." />
    <div className="image-editor__toolbar" style={{ transform: `translate(${position.left}px, ${position.top}px)` }}>
      <button type="button" className="image-editor__grip" aria-label="Drag toolbar"
        onPointerDown={event => {
          drag.current = { x: event.clientX, y: event.clientY, ...position };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (!drag.current) return;
          const bar = event.currentTarget.parentElement?.getBoundingClientRect();
          const stage = event.currentTarget.parentElement?.parentElement?.getBoundingClientRect();
          if (!bar || !stage) return;
          const left = drag.current.left + event.clientX - drag.current.x;
          const top = drag.current.top + event.clientY - drag.current.y;
          setPosition({ left: Math.max(position.left + stage.left - bar.left + 4, Math.min(position.left + stage.right - bar.right - 4, left)),
            top: Math.max(position.top + stage.top - bar.top + 4, Math.min(position.top + stage.bottom - bar.bottom - 4, top)) });
        }}
        onKeyDown={event => {
          const offsets: Record<string, [number, number]> = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] };
          const offset = offsets[event.key];
          const bar = event.currentTarget.parentElement?.getBoundingClientRect();
          const stage = event.currentTarget.parentElement?.parentElement?.getBoundingClientRect();
          if (!offset || !bar || !stage) return;
          event.preventDefault();
          setPosition({ left: Math.max(position.left + stage.left - bar.left + 4, Math.min(position.left + stage.right - bar.right - 4, position.left + offset[0])),
            top: Math.max(position.top + stage.top - bar.top + 4, Math.min(position.top + stage.bottom - bar.bottom - 4, position.top + offset[1])) });
        }}
        onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>⠿</button>
      {!collapsed && tools.map(item => <button type="button" key={item.key} disabled={!ready}
        aria-pressed={tool === item.key} onClick={() => selectTool(item.key)}>
        <span aria-hidden="true">{item.icon}</span>{item.label}
      </button>)}
      <button type="button" aria-label={collapsed ? 'Expand tools' : 'Collapse tools'} aria-expanded={!collapsed}
        onClick={() => { setPosition({ left: 0, top: 0 }); setCollapsed(value => !value); }}>☰</button>
    </div>
    </div>
    {tool === 'comment' && <div className="image-editor__options">
      <input value={comment} onChange={event => setComment(event.target.value)} placeholder="Comment text" aria-label="Comment text" maxLength={200} />
      <span>Click the image to place text.</span>
    </div>}
    {tool === 'resize' && <div className="image-editor__options">
      <label>Width <input type="number" min="1" max="8192" value={width} onChange={event => setWidth(Number(event.target.value))} /></label>
      <label>Height <input type="number" min="1" max="8192" value={height} onChange={event => setHeight(Number(event.target.value))} /></label>
      <button type="button" onClick={resize}>Resize image</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    <div className="image-editor__footer">
      <button type="button" disabled={!undoCount} onClick={undo}>Undo</button>
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" disabled={!ready} onClick={apply}>Apply</button>
    </div>
  </dialog>;
}
