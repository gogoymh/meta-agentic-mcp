import os from 'node:os';

/**
 * A wait budget that grows with the load of the machine (up to six times), so a busy machine does
 * not turn a slow helper program into a wrong answer. Windows reports no load average and keeps the base.
 */
export function loadAdjusted(baseMs: number): number {
  const perCpu = os.loadavg()[0] / Math.max(1, os.cpus().length);
  return Math.round(baseMs * Math.min(6, Math.max(1, perCpu)));
}
