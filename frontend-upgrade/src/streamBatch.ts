/**
 * Coalesce streaming run snapshots so the UI renders at most once per frame
 * and no more often than the batch interval. Long responses stay smooth on
 * WebKit instead of re-rendering for every SSE delta.
 */
export const STREAM_BATCH_INTERVAL_MS = 50;

export interface FrameScheduler {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

export interface StreamBatcherOptions {
  scheduler?: FrameScheduler;
  now?: () => number;
  minIntervalMs?: number;
}

export interface StreamBatcher<T> {
  /** Queue the latest value; intermediate values are dropped until the next flush. */
  push(value: T): void;
  /** Apply immediately, superseding any queued value (use for terminal/interactive updates). */
  pushImmediate(value: T): void;
  /** Apply any queued value right now. */
  flush(): void;
  /** Discard queued work and cancel the pending frame. */
  cancel(): void;
}

function requestFrame(callback: () => void): number {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return window.requestAnimationFrame(() => callback());
  }
  return globalThis.setTimeout(callback, STREAM_BATCH_INTERVAL_MS) as unknown as number;
}

function cancelFrame(handle: number): void {
  if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(handle);
    return;
  }
  globalThis.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
}

export const defaultFrameScheduler: FrameScheduler = {
  request: requestFrame,
  cancel: cancelFrame,
};

function defaultNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function createStreamBatcher<T>(
  apply: (value: T) => void,
  options: StreamBatcherOptions = {},
): StreamBatcher<T> {
  const scheduler = options.scheduler ?? defaultFrameScheduler;
  const now = options.now ?? defaultNow;
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? STREAM_BATCH_INTERVAL_MS);

  let pending: { value: T } | null = null;
  let frame: number | null = null;
  let lastFlushAt = Number.NEGATIVE_INFINITY;

  const flushFrame = () => {
    frame = null;
    if (!pending) return;
    const elapsed = now() - lastFlushAt;
    if (elapsed < minIntervalMs) {
      frame = scheduler.request(flushFrame);
      return;
    }
    const value = pending.value;
    pending = null;
    lastFlushAt = now();
    apply(value);
  };

  return {
    push(value) {
      pending = { value };
      if (frame === null) frame = scheduler.request(flushFrame);
    },
    pushImmediate(value) {
      if (frame !== null) {
        scheduler.cancel(frame);
        frame = null;
      }
      pending = null;
      lastFlushAt = now();
      apply(value);
    },
    flush() {
      if (frame !== null) {
        scheduler.cancel(frame);
        frame = null;
      }
      if (!pending) return;
      const value = pending.value;
      pending = null;
      lastFlushAt = now();
      apply(value);
    },
    cancel() {
      if (frame !== null) {
        scheduler.cancel(frame);
        frame = null;
      }
      pending = null;
    },
  };
}
