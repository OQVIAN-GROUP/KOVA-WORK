export const THREAD_VIRTUALIZE_THRESHOLD = 50;
export const THREAD_VIRTUAL_OVERSCAN = 4;
export const DEFAULT_TURN_HEIGHT = 220;
export const DEFAULT_TURN_GAP = 24;

/** Turns are updated immutably, so unchanged turns can reuse expensive derived content. */
export function cacheTurnData<T extends object, R>(derive: (turn: T) => R): (turn: T) => R {
  const cache = new WeakMap<T, R>();
  return turn => {
    if (!cache.has(turn)) cache.set(turn, derive(turn));
    return cache.get(turn)!;
  };
}

export interface VirtualWindow {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
  startOffset: number;
  endOffset: number;
}

export interface VirtualWindowInput {
  heights: ReadonlyArray<number>;
  scrollTop: number;
  viewportHeight: number;
  gap?: number;
  overscan?: number;
}

function safeHeight(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_TURN_HEIGHT;
}

/**
 * Compute the rendered turn range and flex spacers for a windowed thread.
 * Spacers compensate for the flex gap they replace while preserving the
 * exact total scroll height of the unvirtualized list.
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const heights = input.heights.map(safeHeight);
  const count = heights.length;
  const gap = Number.isFinite(input.gap) ? Math.max(0, input.gap ?? DEFAULT_TURN_GAP) : DEFAULT_TURN_GAP;
  const overscan = Number.isFinite(input.overscan)
    ? Math.max(0, Math.floor(input.overscan ?? THREAD_VIRTUAL_OVERSCAN))
    : THREAD_VIRTUAL_OVERSCAN;

  if (count === 0) {
    return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0, totalHeight: 0, startOffset: 0, endOffset: 0 };
  }

  const offsets = new Array<number>(count);
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    offsets[i] = cursor;
    cursor += heights[i] + gap;
  }
  const totalHeight = cursor - gap;

  const viewport = typeof input.viewportHeight === 'number' && Number.isFinite(input.viewportHeight) && input.viewportHeight > 0
    ? input.viewportHeight
    : 1;
  const maxScroll = Math.max(0, totalHeight - viewport);
  const requestedScroll = typeof input.scrollTop === 'number' && Number.isFinite(input.scrollTop)
    ? input.scrollTop
    : 0;
  const scrollTop = Math.min(maxScroll, Math.max(0, requestedScroll));

  let firstVisible = -1;
  let lastVisible = -1;
  for (let i = 0; i < count; i += 1) {
    const top = offsets[i];
    const bottom = top + heights[i];
    if (bottom <= scrollTop) continue;
    if (top >= scrollTop + viewport) break;
    if (firstVisible === -1) firstVisible = i;
    lastVisible = i;
  }
  if (firstVisible === -1) {
    firstVisible = count - 1;
    lastVisible = count - 1;
  }

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(count, lastVisible + 1 + overscan);
  const topSpacer = start > 0 ? offsets[start] - gap : 0;
  const bottomSpacer = end < count ? totalHeight - offsets[end] : 0;

  return {
    start,
    end,
    topSpacer,
    bottomSpacer,
    totalHeight,
    startOffset: offsets[start],
    endOffset: offsets[end - 1] + heights[end - 1],
  };
}

export interface EstimatedTurn {
  prompt?: string;
  output?: string;
  thinking?: string;
  plan?: string;
  toolCalls?: ReadonlyArray<{ running?: boolean }>;
  steeredMessages?: ReadonlyArray<string>;
  status?: string;
  fallbackFrom?: string;
}

function textLines(text: string | undefined, charsPerLine: number): number {
  if (!text) return 0;
  let lines = 0;
  for (const line of text.split('\n')) {
    lines += Math.max(1, Math.ceil(line.length / charsPerLine));
  }
  return lines;
}

/** Heuristic height for turns that have not been measured yet. */
export function estimateTurnHeight(turn: EstimatedTurn): number {
  let height = 112;
  height += textLines(turn.prompt, 72) * 20;

  if (turn.output) {
    height += 44 + textLines(turn.output, 86) * 21;
  }

  const hasSteps = Boolean(turn.thinking || turn.plan) || Boolean(turn.toolCalls && turn.toolCalls.length > 0);
  if (hasSteps) {
    height += 46;
    if (turn.status === 'running') {
      height += textLines(turn.plan, 70) * 19;
      height += textLines(turn.thinking, 86) * 18;
      height += (turn.toolCalls?.length ?? 0) * 38;
    }
  }

  if (turn.fallbackFrom) height += 20;
  if (turn.steeredMessages?.length) height += turn.steeredMessages.length * 24;

  return Math.max(120, Math.min(6000, Math.round(height)));
}
