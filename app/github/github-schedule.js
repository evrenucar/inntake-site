// Device writes are already durable when an edit reaches this scheduler.
// Batch pauses within a paragraph, but keep syncing during longer sessions.
const draftQuietMs = 5000;
const maxBatchMs = 20000;

export function autoSync({work, available, clock = Date.now, timers = globalThis, intervalMs = 45000}) {
  let timer, running = false, blocked = false, failures = 0, retryAt = 0;
  let pending = false, firstEdit = null, editDue = null;
  function cancelTimer() { timers.clearTimeout(timer); timer = undefined; }
  function stop() {
    cancelTimer();
    pending = false;
    firstEdit = editDue = null;
  }
  function schedule(delay = 0) {
    cancelTimer();
    if (blocked || !available()) return;
    if (running) { pending = true; return; }
    // A poll, focus event or manual completion may arrive during a batch.
    // Only the explicit manual request itself should bypass its deadline.
    const now = clock();
    timer = timers.setTimeout(tick, Math.max(0, editDue === null ? delay : editDue - now, retryAt - now));
  }
  function edited(event) {
    if (blocked || !available() && !running) return;
    const now = clock();
    firstEdit ??= now;
    editDue = Math.min(firstEdit + maxBatchMs, now + (event?.detail?.draft ? draftQuietMs : 1200));
    // A slow transfer must not start another transfer immediately on return.
    if (!running) schedule();
  }
  function typing() {
    // Do not schedule work for unsaved text. While there is already a durable
    // batch, keep its timer out of the middle of a new burst of typing.
    if (editDue === null) return;
    editDue = Math.min(firstEdit + maxBatchMs, clock() + draftQuietMs);
    if (!running) schedule();
  }
  async function tick() {
    if (!available() || blocked || running) return;
    running = true;
    const fromEdit = editDue !== null;
    pending = false;
    firstEdit = editDue = null;
    try {
      const result = await work({fromEdit});
      blocked ||= !!result?.pause;
      pending ||= !!result?.pending;
      failures = 0;
      retryAt = 0;
    } catch (error) {
      failures++;
      retryAt = clock() + Math.max(error.retryAfter || 0, Math.min(900000, 5000 * 2 ** Math.min(failures - 1, 8)));
    } finally {
      running = false;
      schedule(pending ? 1200 : failures ? 0 : intervalMs);
    }
  }
  function resume(delay = 0, {resetBackoff = false} = {}) {
    blocked = false;
    if (resetBackoff) { retryAt = 0; failures = 0; }
    schedule(delay);
  }
  return {schedule, edited, typing, stop, pause() { blocked = true; stop(); }, resume};
}
