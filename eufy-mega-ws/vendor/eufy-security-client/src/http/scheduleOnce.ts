/** Longest delay a single Node timer accepts (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

export interface OnceTimer {
  cancel(): void;
}

/**
 * Run `task` once at `when`. Delays beyond the Node timer limit are chained, so a token that
 * expires in weeks still fires on time. A date that is not in the future never runs, matching the
 * previous scheduler. The timer does not keep the process alive. The task
 * must handle its own errors.
 */
export function scheduleOnce(when: Date, task: () => void | Promise<void>, now: () => number = Date.now): OnceTimer | undefined {
  const target = when.getTime();
  if (!Number.isFinite(target) || target <= now()) return undefined;
  let handle: NodeJS.Timeout | undefined;
  const arm = (): void => {
    const remaining = target - now();
    if (remaining <= 0) {
      handle = undefined;
      void Promise.resolve().then(task).catch(() => undefined);
      return;
    }
    handle = setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
    handle.unref?.();
  };
  arm();
  return {
    cancel(): void {
      if (handle !== undefined) clearTimeout(handle);
      handle = undefined;
    },
  };
}
