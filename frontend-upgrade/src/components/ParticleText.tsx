import { useMotionProfile } from '../PerformanceSettings';
import { useEffect, useRef } from 'react';
import './ParticleText.css';
import { particleFade, particleGather } from './particleTextMotion';

type Particle = { x: number; y: number; sx: number; sy: number };

export function ParticleText({ text = 'KOVA WORK' }: { text?: string }) {
  const profile = useMotionProfile();
  const host = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const label = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = host.current, surface = canvas.current, word = label.current;
    const ctx = surface?.getContext('2d');
    if (profile === 'Efficiency' || !el || !surface || !word || !ctx) return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const reduced = () => media.matches || document.documentElement.dataset.reducedMotion === 'true';
    let particles: Particle[] = [], width = 0, height = 0, frame = 0, start = 0, finished = false;
    let mask: HTMLCanvasElement | null = null;
    const stop = () => { cancelAnimationFrame(frame); frame = 0; };
    const finish = () => {
      stop();
      finished = true;
      particles = [];
      surface.width = surface.height = 0;
      resize?.disconnect();
      el.removeAttribute('data-animating');
      el.style.removeProperty('--particle-fade');
    };
    const draw = (now: number) => {
      frame = 0;
      if (reduced()) { finish(); return; }
      if (document.hidden) return;
      const elapsed = now - start;
      if (particleGather(elapsed, width, width).t >= 1) { finish(); return; }
      ctx.clearRect(0, 0, width, height);
      const path = new Path2D();
      for (const p of particles) {
        const { ease } = particleGather(elapsed, p.x, width);
        const x = p.x + p.sx * (1 - ease), y = p.y + p.sy * (1 - ease);
        path.moveTo(x + 1.1, y); path.arc(x, y, 1.1, 0, Math.PI * 2);
      }
      ctx.fillStyle = '#588aff';
      ctx.fill(path);
      // Keep moving dots inside the letter shapes.
      if (mask) {
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(mask, 0, 0, width, height);
        ctx.globalCompositeOperation = 'source-over';
      }
      el.style.setProperty('--particle-fade', String(particleFade(elapsed)));
      frame = requestAnimationFrame(draw);
    };
    const resume = () => {
      if (!frame && !finished && !document.hidden && particles.length) frame = requestAnimationFrame(draw);
    };
    const build = () => {
      if (finished) return;
      stop();
      if (reduced()) { finish(); return; }
      const rect = el.getBoundingClientRect();
      width = rect.width; height = rect.height;
      if (!width || !height) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      surface.width = Math.round(width * ratio);
      surface.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      mask = document.createElement('canvas');
      mask.width = Math.ceil(width); mask.height = Math.ceil(height);
      const ink = mask.getContext('2d');
      if (!ink) return;
      const style = getComputedStyle(word);
      const size = parseFloat(style.fontSize);
      ink.font = `800 ${size}px ${style.fontFamily}`;
      ink.textAlign = 'center'; ink.textBaseline = 'middle';
      ink.fillText(text, width / 2, height / 2);
      const pixels = ink.getImageData(0, 0, mask.width, mask.height).data;
      particles = [];
      const step = profile === 'Balanced' ? 5 : 4;
      for (let y = 0; y < mask.height; y += step) for (let x = 0; x < mask.width; x += step) {
        if (pixels[(y * mask.width + x) * 4 + 3] < 128) continue;
        const angle = ((x * 13 + y * 7) % 101) * 2.39996;
        particles.push({ x, y, sx: Math.cos(angle) * 190, sy: Math.sin(angle) * 190 });
      }
      if (!particles.length) return;
      if (!start) start = performance.now();
      el.dataset.animating = 'true';
      resume();
    };
    const visibility = () => { if (document.hidden) stop(); else resume(); };
    const resize = window.ResizeObserver ? new ResizeObserver(build) : null;
    resize?.observe(el);
    media.addEventListener('change', build);
    document.addEventListener('visibilitychange', visibility);
    build();
    return () => {
      stop(); resize?.disconnect();
      media.removeEventListener('change', build);
      document.removeEventListener('visibilitychange', visibility);
      el.removeAttribute('data-animating');
      el.style.removeProperty('--particle-fade');
    };
  }, [text, profile]);

  return <span className="particle-text" ref={host}>
    <span className="particle-text__label" ref={label}>{text}</span>
    <canvas ref={canvas} aria-hidden="true" />
  </span>;
}
