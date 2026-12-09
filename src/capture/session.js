import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parseInventory } from '../binary/inventory.js';
import { need, whole } from '../error.js';
import { checkpointChannel } from './channel.js';
import { childObserver } from './linux.js';

const EXPECTED_PHASES = [1, 2];
const CONDITIONS = new Set(['normal', 'draft', 'blocked']);

export function checkCondition(condition) {
  need(CONDITIONS.has(condition), 'INPUT', 'Condition must be normal, draft or blocked');
  return condition;
}

export function elapsed(start) {
  return Math.round((performance.now() - start) * 1000) / 1000;
}

export async function captureRun(bench, condition, { timeoutMs = 3000 } = {}) {
  checkCondition(condition);
  whole(timeoutMs, 100, 30_000, 'checkpoint timeout');
  const artifacts = parseInventory(bench);
  const started = performance.now();
  const child = spawn(bench.controller.path, [condition], {
    cwd: bench.directory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const channel = checkpointChannel(child, timeoutMs, EXPECTED_PHASES);
  try {
    const first = await channel.next();
    const observe = childObserver(child, bench, artifacts);
    const opening = await observe(first);
    const waiting = channel.next();
    channel.release();
    const second = await waiting;
    const settled = await observe(second);
    const termination = await channel.finish();
    return { termination, elapsedMs: elapsed(started), samples: [opening, settled] };
  } finally {
    await channel.stop();
  }
}
