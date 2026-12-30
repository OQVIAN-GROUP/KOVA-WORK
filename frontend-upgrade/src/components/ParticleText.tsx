import { useMotionProfile } from '../PerformanceSettings';
import { useEffect, useRef } from 'react';
import './ParticleText.css';
import { particleGather, particleRepel } from './particleTextMotion';

type Particle = { x: number; y: number; sx: number; sy: number; phase: number };
export function ParticleText({ text = 'KOVA WORK' }: { text?: string }) {
  const profile = useMotionProfile();
  const host = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const label = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (profile === "Efficiency") return;
    const el = host.current, surface = canvas.current, word = label.current;
    const ctx = surface?.getContext('2d');
    if (!el || !surface || !word || !ctx) return;
    if (!window.ResizeObserver || !window.IntersectionObserver) return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    let particles: Particle[] = [], width = 0, height = 0, frame = 0;
    let color = getComputedStyle(el).color;
    let accent = getComputedStyle(el).getPropertyValue('--accent').trim();
    let start = 0, visible = true, pointer: { x: number; y: number } | null = null;
    let burst: { x: number; y: number; at: number } | null = null;
    const reduced = () => media.matches || document.documentElement.dataset.reducedMotion === 'true';
    const stop = () => { cancelAnimationFrame(frame); frame = 0; };
    const build = () => {
      stop();
      el.removeAttribute('data-ready');
      if (reduced()) return;
      const rect = el.getBoundingClientRect();
      width = rect.width; height = rect.height;
      if (!width || !height) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      surface.width = Math.round(width * ratio);
      surface.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const mask = document.createElement('canvas');
      mask.width = Math.ceil(width); mask.height = Math.ceil(height);
      const ink = mask.getContext('2d');
      if (!ink) return;
      const style = getComputedStyle(word);
      let size = parseFloat(style.fontSize);
      ink.font = `800 ${size}px ${style.fontFamily}`;
      const measured = ink.measureText(text).width;
      if (measured > width - 8) size *= (width - 8) / measured;
      ink.font = `800 ${size}px ${style.fontFamily}`;
      ink.textAlign = 'center'; ink.textBaseline = 'middle';
      ink.fillText(text, width / 2, height / 2);
      const pixels = ink.getImageData(0, 0, mask.width, mask.height).data;
      particles = [];
      const step = profile === 'Balanced' ? 5 : 4;
      for (let y = 0; y < mask.height; y += step) for (let x = 0; x < mask.width; x += step) {
        if (pixels[(y * mask.width + x) * 4 + 3] < 128) continue;
        const phase = (x * 13 + y * 7) % 101;
        const angle = phase * 2.39996;
        particles.push({ x, y, sx: Math.cos(angle) * 190, sy: Math.sin(angle) * 190, phase });
      }
      if (!particles.length) return;
      start = performance.now();
      el.dataset.ready = 'true';
      resume();
    };
    const draw = (now: number) => {
      frame = 0;
      if (!visible || document.hidden || reduced()) return;
      ctx.clearRect(0, 0, width, height);
      const elapsed = now - start;
      const driftTime = Math.min(elapsed, 2020);
      const base = new Path2D(), gathering = new Path2D();
      for (const p of particles) {
        const { t, ease } = particleGather(elapsed, p.x, width);
        let x = p.x + p.sx * (1 - ease) + Math.sin(driftTime / 900 + p.phase) * .8 * ease;
        let y = p.y + p.sy * (1 - ease) + Math.cos(driftTime / 1100 + p.phase) * .8 * ease;
        if (pointer) {
          ({ x, y } = particleRepel(x, y, pointer));
        }
        if (burst) {
          const age = (now - burst.at) / 900;
          if (age < 1) {
            const dx = p.x - burst.x, dy = p.y - burst.y, d = Math.hypot(dx, dy) || 1;
            const force = 190 * Math.sin(Math.max(0, age) * Math.PI) * (1 - Math.min(d / 220, .9));
            x += dx / d * force; y += dy / d * force;
          }
        }
        const path = t < 1 ? gathering : base;
        path.moveTo(x + 1.1, y); path.arc(x, y, 1.1, 0, Math.PI * 2);
      }
      ctx.fillStyle = color; ctx.fill(base);
      ctx.fillStyle = accent || color; ctx.fill(gathering);
      if (burst && now - burst.at >= 900) burst = null;
      if (burst || particleGather(elapsed, width, width).t < 1) resume();
    };
    function resume() {
      if (!frame && visible && !document.hidden && !reduced() && particles.length) frame = requestAnimationFrame(draw);
    }
    const point = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const move = (e: PointerEvent) => { pointer = point(e); resume(); };
    const leave = () => { pointer = null; resume(); };
    const click = (e: PointerEvent) => { burst = { ...point(e), at: performance.now() }; resume(); };
    const visibility = () => { if (document.hidden) { stop(); leave(); } else resume(); };
    const preference = () => { stop(); build(); };
    const resize = new ResizeObserver(build);
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) resume(); else { stop(); leave(); }
    });
    const settings = new MutationObserver(() => {
      color = getComputedStyle(el).color;
      accent = getComputedStyle(el).getPropertyValue('--accent').trim();
      if (reduced() !== (el.dataset.ready !== 'true')) preference();
      else resume();
    });
    settings.observe(document.documentElement, { attributes: true, attributeFilter: ['data-reduced-motion', 'data-theme', 'class', 'style'] });
    resize.observe(el); intersection.observe(el);
    media.addEventListener('change', preference);
    document.addEventListener('visibilitychange', visibility);
    el.addEventListener('pointermove', move); el.addEventListener('pointerleave', leave); el.addEventListener('pointerdown', click);
    build();
    return () => {
      stop(); resize.disconnect(); intersection.disconnect(); settings.disconnect();
      media.removeEventListener('change', preference);
      document.removeEventListener('visibilitychange', visibility);
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerleave', leave); el.removeEventListener('pointerdown', click);
      el.removeAttribute('data-ready');
    };
  }, [text, profile]);

  return <span className="particle-text" ref={host}>
    <span className="particle-text__label" ref={label}>{text}</span>
    <canvas ref={canvas} aria-hidden="true" />
  </span>;
}
