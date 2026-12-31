import { loginTransition } from '../../oauthState';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { oauthOpenrouterStart, oauthOpenrouterStatus } from '../../engineRuntimeIpc';
import { PROVIDERS_CHANGED_EVENT } from '../../connectProviderLogic';

type Service = 'OpenRouter' | 'GitHub';
type Device = { verificationUri: string; deviceCode: string; userCode: string; interval: number; expiresIn: number };
type Status = { state: string; error?: string | null };

export default function ProviderLogin({ refresh }: { refresh: () => void }) {
  const [client, setClient] = useState('');
  const [github, setGithub] = useState(false);
  const [pending, setPending] = useState<Service | null>(null);
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const timer = useRef<number>();
  const request = useRef(0);

  function stop() {
    request.current++;
    window.clearTimeout(timer.current);
    setPending(null);
    setUrl('');
    setCode('');
    setMessage('');
  }

  useEffect(() => () => {
    request.current++;
    window.clearTimeout(timer.current);
  }, []);

  async function signIn(service: Service) {
    const id = ++request.current;
    let state = loginTransition('idle', 'start');
    setPending(service);
    setError('');
    setMessage('Starting sign-in…');
    const clientId = client.trim() || null;
    let device: Device | undefined;
    const fail = (reason: string) => {
      if (id !== request.current) return;
      stop();
      setError(reason);
    };
    try {
      if (service === 'GitHub') {
        device = await invoke<Device>('oauth_github_device_start', { clientId });
        if (id !== request.current) return;
        if (device.verificationUri !== 'https://github.com/login/device') throw new Error('Invalid verification address');
        setUrl(device.verificationUri);
        setCode(device.userCode);
        setMessage('Enter this code at github.com/login/device to allow profile access.');
      } else {
        // The native listener outlives this panel. Rejoin a pending flow instead of opening another.
        const status = await oauthOpenrouterStatus();
        if (id !== request.current) return;
        const flow = status.state !== 'pending' ? await oauthOpenrouterStart() : null;
        if (id !== request.current) return;
        if (flow) setUrl(flow.authUrl);
        setMessage('Finish signing in with OpenRouter in your browser. Close that tab to abandon sign-in.');
      }
      let delay = device ? Math.max(1, device.interval) * 1000 : 2000;
      const expires = Date.now() + (device?.expiresIn ?? 210) * 1000;
      const poll = async () => {
        if (id !== request.current) return;
        if (Date.now() >= expires) return fail('Sign-in expired. Try again.');
        try {
          const result = device
            ? await invoke<Status>('oauth_github_device_poll', { clientId, deviceCode: device.deviceCode })
            : await oauthOpenrouterStatus();
          if (id !== request.current) return;
          state = loginTransition(state, result.state);
          if (state === 'pending') {
            if (result.error === 'slow_down') delay += 5000;
            timer.current = window.setTimeout(poll, delay);
            return;
          }
          if (state !== 'completed') return fail(`${service} sign-in was declined or expired. Try again.`);
          stop();
          setMessage(`${service} credentials saved in Secret vault.`);
          if (!device) {
            window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: 'openrouter-api' } }));
            refresh();
          }
        } catch {
          fail(`Could not check ${service} sign-in. Try again.`);
        }
      };
      timer.current = window.setTimeout(poll, delay);
    } catch {
      fail(service === 'GitHub' ? 'Could not start GitHub sign-in. Check your OAuth app client ID and device flow settings.' : 'Could not start OpenRouter sign-in.');
    }
  }

  return <div className="sp-inline-pad sp-control-inline">
    <span className="sp-row-title">Browser sign-in</span>
    {!pending && <>
      <button className="sp-btn" type="button" onClick={() => void signIn('OpenRouter')}>Connect with OpenRouter (1-Click OAuth)</button>
      <button className="sp-btn" type="button" aria-expanded={github} onClick={() => { setGithub(!github); setError(''); setMessage(''); }}>Connect with GitHub (Device Flow)</button>
      {github && <>
        <input className="sp-input" aria-label="GitHub OAuth app client ID" placeholder="Client ID (or use environment)"
          value={client} onChange={event => setClient(event.target.value)} />
        <button className="sp-btn" type="button" onClick={() => void signIn('GitHub')}>Get device code</button>
        <span className="sp-caption">Profile access only. Uses KOVA_GITHUB_OAUTH_CLIENT_ID if left blank.</span>
      </>}
    </>}
    {message && <span className="sp-caption" role="status">{message} {code && <strong style={{ userSelect: 'all' }}>{code}</strong>}</span>}
    {code && <button type="button" className="sp-btn" onClick={() => void navigator.clipboard.writeText(code)
      .catch(() => setError('Select and copy the device code manually.'))}>Copy code</button>}
    {url && <button type="button" className="sp-btn" onClick={() => void invoke('shell_open_url', { url })
      .catch(() => setError('Could not open the sign-in page.'))}>{code ? url : 'Open sign-in page'}</button>}
    {pending && <button type="button" className="sp-btn" onClick={stop}>Stop waiting</button>}
    {error && <span className="sp-banner sp-banner--error" role="alert">{error}</span>}
  </div>;
}
