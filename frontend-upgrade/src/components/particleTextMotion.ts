export function particleGather(elapsed: number, x: number, width: number) {
  const t = Math.max(0, Math.min(1, (elapsed - x / width * 420) / 1600));
  return { t, ease: 1 - Math.pow(1 - t, 3) };
}

export function particleRepel(x: number, y: number, pointer: { x: number; y: number }) {
  const dx = x - pointer.x, dy = y - pointer.y, distance = Math.hypot(dx, dy);
  if (!distance || distance >= 120) return { x, y };
  const force = 42 * (1 - distance / 120) / distance;
  return { x: x + dx * force, y: y + dy * force };
}
