import { useRef } from 'react';
import { AI_AGENT_MAX_AVATAR } from '../aiTeam';
import './AgentAvatar.css';

export function AgentAvatar({ value }: { value: string }) {
  if (value.startsWith('data:image/jpeg;base64,')) return <img className="team-avatar" alt="" src={value} />;
  return <svg className="team-avatar" data-style={value} viewBox="0 0 40 40" aria-hidden="true">
    <rect width="40" height="40" rx="12" fill="currentColor" fillOpacity=".16" />
    <g fill="currentColor">
      {value === 'orbit' ? <>
        <circle cx="20" cy="20" r="6"/>
        <ellipse cx="20" cy="20" rx="15" ry="8" stroke="currentColor" strokeWidth="1.5" fill="none" transform="rotate(-35 20 20)" />
        <circle cx="31" cy="10" r="3" />
      </> : value === 'wave' ? [12,20,26,20,12].map((h,i) =>
        <rect key={i} x={8+i*5} y={20-h/2} width="4" height={h} rx="2" />) :
        <path d="M20 4Q22 18 36 20Q22 22 20 36Q18 22 4 20Q18 18 20 4" />}
    </g>
  </svg>;
}

async function thumbnail(file: File) {
  if (!/^image\/(jpeg|png|webp|gif)$/i.test(file.type) || file.size > 10*1024*1024)
    throw new Error('Choose a JPEG, PNG, WebP or GIF up to 10 MB.');
  const image = new Image();
  image.src = URL.createObjectURL(file);
  try {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 144;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image processing is unavailable.');
    const { naturalWidth: w, naturalHeight: h } = image;
    const size = Math.min(w,h);
    context.drawImage(image,(w-size)/2,(h-size)/2,size,size,0,0,144,144);
    const data = canvas.toDataURL('image/jpeg',.85);
    if (data.length > AI_AGENT_MAX_AVATAR) throw new Error('Choose a smaller picture.');
    return data;
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

export function AvatarPicker({ value, disabled, onChange, setBusy, setError }: {
  value: string | null;
  disabled: boolean;
  onChange: (value: string | null) => void;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <div className="team-avatar-picker ox-field--full" role="group" aria-label="Profile picture">
    {['orbit','spark','wave'].map(style => <button type="button" key={style} disabled={disabled}
      aria-label={style + ' avatar'} title={style} aria-pressed={value === style}
      onClick={() => onChange(value === style ? null : style)}>
      <AgentAvatar value={style} />
    </button>)}
    {value?.startsWith('data:') && <button type="button" disabled={disabled} aria-label="Remove picture"
      title="Remove picture" aria-pressed="true" onClick={() => onChange(null)}>
      <AgentAvatar value={value} />
    </button>}
    <button type="button" className="ox-btn" disabled={disabled} onClick={() => input.current?.click()}>Upload picture</button>
    <input hidden ref={input} type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={async event => {
      const file = event.target.files?.[0];
      if (!file) return;
      event.target.value = '';
      setBusy(true);
      setError('');
      try { onChange(await thumbnail(file)); }
      catch (error) { setError(error instanceof Error ? error.message : 'Unable to read picture.'); }
      finally { setBusy(false); }
    }}/>
  </div>;
}
