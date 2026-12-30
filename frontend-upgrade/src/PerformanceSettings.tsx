import { useEffect, useSyncExternalStore } from 'react';
import { safeGetItem, safeSetItem } from './storage';
import { frameProfile } from './frameProfile';

const modes = ['Automatic', 'Efficiency', 'Balanced', 'Quality'] as const;
type Mode = typeof modes[number];
const key = 'kova-performance';
const saved = safeGetItem(key);
let mode = modes.find(m => m === saved) ?? 'Automatic';
let measured: Exclude<Mode, 'Automatic'> = 'Balanced';
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
const current = () => mode === 'Automatic' ? measured : mode;
function publish() {
  document.documentElement.dataset.performance = current();
  listeners.forEach(fn => fn());
}

function motionProfile() {
  return document.documentElement.dataset.reducedMotion === 'true' ? 'Efficiency' : current();
}

export function useMotionProfile() {
  return useSyncExternalStore(subscribe, motionProfile);
}

export function useAdaptivePerformance() {
  const selected = useSyncExternalStore(subscribe, () => mode);
  useEffect(() => {
    const observer = new MutationObserver(publish);
    observer.observe(document.documentElement, { attributeFilter: ['data-reduced-motion'] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    publish();
    if (selected !== 'Automatic') return;
    let frame = 0, last = 0, next = 0, count = 0, elapsed = 0;
    // Sample short scroll bursts only. Never run a background benchmark.
    function sample(now: number) {
      frame = 0;
      if (document.hidden) return;
      if (last) { elapsed += now - last; count++; }
      last = now;
      if (count < 18) { frame = requestAnimationFrame(sample); return; }
      next = now + 15000;
      measured = frameProfile(elapsed / count);
      publish();
    }
    function start() {
      if (frame || performance.now() < next || document.hidden) return;
      last = count = elapsed = 0;
      frame = requestAnimationFrame(sample);
    }
    document.addEventListener('scroll', start, {capture: true, passive: true});
    return () => {
      document.removeEventListener('scroll', start, true);
      cancelAnimationFrame(frame);
    };
  }, [selected]);
}

export default function PerformanceSettings() {
  const selected = useSyncExternalStore(subscribe, () => mode);
  const active = useMotionProfile();
  return <section className="sp-sheet">
    <div className="sp-sheet-head"><h2>Performance</h2></div>
    <div className="sp-inline-pad">
      <div className="performance-grid" role="group" aria-label="Visual effects">
        {modes.map(m => <button type="button" key={m} aria-pressed={m === selected} onClick={() => {
          mode = m;
          safeSetItem(key, mode);
          publish();
        }}>
          <span className="sp-row-title">{m}</span>
          <span className="sp-row-desc">{m === 'Automatic' ? 'Adapt to scrolling. Currently ' + active + '.' :
            m === 'Efficiency' ? 'Static branding and simple controls.' :
            m === 'Balanced' ? 'Fewer particles and lighter transitions.' : 'Full particle and hover effects.'}</span>
        </button>)}
      </div>
      <p className="sp-row-desc">Saved on this device. Reduce motion takes priority over these effects.</p>
    </div>
  </section>;
}
