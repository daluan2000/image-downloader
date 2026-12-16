/** Combine requests using the latest arguments, with a deadline for continuous input. */
export function createRateLimiter(callback, { wait, maxWait, leading = false }) {
  let args = null;
  let firstRequestAt = 0;
  let lastRunAt = -Infinity;
  let timer = null;
  let deadline = null;

  function clearPending() {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    deadline = null;
    args = null;
  }

  function flush() {
    if (args === null) return;
    const latestArgs = args;
    clearPending();
    lastRunAt = performance.now();
    callback(...latestArgs);
  }

  function schedule(...latestArgs) {
    const now = performance.now();
    const wasPending = args !== null;
    args = latestArgs;
    if (!wasPending) {
      firstRequestAt = now;
      if (leading && now - lastRunAt >= wait) {
        flush();
        return;
      }
    }

    const nextDeadline = Math.min(now + wait, firstRequestAt + maxWait);
    if (deadline === nextDeadline) return;
    if (timer !== null) window.clearTimeout(timer);
    deadline = nextDeadline;
    timer = window.setTimeout(flush, Math.ceil(nextDeadline - now));
  }

  schedule.flush = flush;
  schedule.cancel = () => {
    clearPending();
    lastRunAt = -Infinity;
  };
  return schedule;
}
