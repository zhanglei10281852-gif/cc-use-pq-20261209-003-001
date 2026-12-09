import { spawn } from 'node:child_process';
import { rename } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { parseInventory, SWAP_SYMBOLS } from '../binary/inventory.js';
import { need, whole } from '../error.js';
import { checkpointChannel } from './channel.js';
import { childObserver } from './linux.js';
import { checkCondition, elapsed } from './session.js';

const SWAP_PHASES = [1, 2, 3];
const SWAP_SCENARIOS = ['clean', 'pending', 'missed'];

export function checkScenario(scenario, code = 'INPUT') {
  need(SWAP_SCENARIOS.includes(scenario), code, 'Scenario must be clean, pending or missed');
  return scenario;
}

function lostPhase(phase, error) {
  return {
    phase,
    status: 'lost',
    reason: { code: error.code ?? 'CAPTURE', message: error.message },
  };
}

export async function captureSwap(bench, scenario, condition, { timeoutMs = 3000 } = {}) {
  checkScenario(scenario);
  checkCondition(condition);
  whole(timeoutMs, 100, 30_000, 'checkpoint timeout');
  const artifacts = parseInventory(bench, SWAP_SYMBOLS);
  const started = performance.now();
  const child = spawn(bench.controller.path, [scenario, condition], {
    cwd: bench.directory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const channel = checkpointChannel(child, timeoutMs, SWAP_PHASES);
  const phases = [];
  try {
    for (const phase of SWAP_PHASES) {
      await channel.next();
      const commissioned = phase === 1
        ? artifacts.filter(({ role }) => role !== 'incoming')
        : artifacts;
      try {
        const sample = await childObserver(child, bench, commissioned)(phase);
        phases.push({ phase, status: 'observed', sample });
      } catch (error) {
        phases.push(lostPhase(phase, error));
      }
      if (phase === 1) await rename(bench.rotation.staged, bench.rotation.deployed);
      if (phase < SWAP_PHASES.length) channel.release();
    }
    const termination = await channel.finish();
    return { termination, elapsedMs: elapsed(started), phases };
  } finally {
    await channel.stop();
  }
}
