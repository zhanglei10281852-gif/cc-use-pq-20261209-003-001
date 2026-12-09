import { checkCondition } from '../capture/session.js';
import { exactKeys, need } from '../error.js';
import { validateSample } from './frame.js';
import { checkSite } from './verdict.js';

export const SWAP_SCHEMA = 'vent-trace/swap-1';
const SWAP_PHASES = [1, 2, 3];
const BASELINE_ROLES = ['controller', 'legacy'];
const ROTATED_ROLES = ['controller', 'legacy', 'incoming'];

function validateSwapSample(sample, phase) {
  return validateSample(sample, phase, phase === 1 ? BASELINE_ROLES : ROTATED_ROLES);
}

function validateLost(entry, phase) {
  exactKeys(entry, ['phase', 'status', 'reason'], 'phase evidence', 'EVIDENCE');
  need(entry.phase === phase, 'EVIDENCE', 'Missing or unordered checkpoint evidence');
  exactKeys(entry.reason, ['code', 'message'], 'lost checkpoint reason', 'EVIDENCE');
  need(typeof entry.reason.code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(entry.reason.code) &&
    typeof entry.reason.message === 'string' && entry.reason.message.length > 0 &&
    entry.reason.message.length <= 512, 'EVIDENCE', 'Invalid lost checkpoint reason');
  return { phase, status: 'lost', reason: entry.reason };
}

export function validateSwapCapture(capture) {
  exactKeys(capture, ['termination', 'elapsedMs', 'phases'], 'swap capture', 'EVIDENCE');
  exactKeys(capture.termination, ['code', 'signal'], 'termination', 'EVIDENCE');
  need(capture.termination.code === 0 && capture.termination.signal === null &&
    Number.isFinite(capture.elapsedMs) && capture.elapsedMs >= 0, 'EVIDENCE', 'Incomplete controller run');
  need(Array.isArray(capture.phases) && capture.phases.length === SWAP_PHASES.length, 'EVIDENCE',
    'Expected the complete baseline, overlap and handover sequence');
  const entries = capture.phases.map((entry, index) => {
    const phase = SWAP_PHASES[index];
    if (entry?.status === 'observed') {
      exactKeys(entry, ['phase', 'status', 'sample'], 'phase evidence', 'EVIDENCE');
      need(entry.phase === phase, 'EVIDENCE', 'Missing or unordered checkpoint evidence');
      return { phase, status: 'observed', sample: validateSwapSample(entry.sample, phase) };
    }
    if (entry?.status === 'lost') return validateLost(entry, phase);
    need(false, 'EVIDENCE', 'Unknown swap checkpoint status');
  });
  const identities = new Map();
  for (const entry of entries.filter(({ status }) => status === 'observed')) {
    for (const image of entry.sample.images) {
      const prior = identities.get(image.role);
      need(!prior || (prior.sha256 === image.sha256 && prior.buildId === image.buildId &&
        prior.bias === image.bias), 'EVIDENCE', 'Image identity changed between checkpoints');
      identities.set(image.role, image);
    }
  }
  need(identities.has('controller') && identities.has('legacy'), 'EVIDENCE', 'Missing baseline image evidence');
  const legacy = identities.get('legacy');
  const incoming = identities.get('incoming');
  need(!incoming || (legacy.sha256 !== incoming.sha256 && legacy.buildId !== incoming.buildId),
    'EVIDENCE', 'Rotated packages must be distinct builds');
  return entries;
}

function observedPhase(entry) {
  const { provider } = entry.sample;
  const image = entry.sample.images.find(({ role }) => role === provider.role);
  return {
    phase: entry.phase,
    status: 'observed',
    provider: {
      role: provider.role,
      symbol: provider.symbol,
      buildId: provider.buildId,
      sha256: image.sha256,
    },
  };
}

export function assessSwap(capture, site, condition) {
  checkSite(site);
  checkCondition(condition);
  const entries = validateSwapCapture(capture);
  const concerns = [];
  const phases = entries.map((entry) => {
    if (entry.status === 'lost') {
      concerns.push({ code: 'PHASE_LOST', phase: entry.phase, reason: entry.reason.code });
      return { phase: entry.phase, status: 'lost', reason: entry.reason };
    }
    return observedPhase(entry);
  });
  const [baseline] = phases;
  if (baseline.status === 'observed' &&
      (baseline.provider.role !== 'legacy' || baseline.provider.symbol !== 'fresh_profile')) {
    concerns.push({
      code: 'BASELINE_PROVIDER',
      phase: 1,
      expected: 'legacy/fresh_profile',
      observed: baseline.provider.role + '/' + baseline.provider.symbol,
    });
  }
  for (const entry of phases.slice(1)) {
    if (entry.status === 'observed' && entry.provider.role !== 'legacy' && entry.provider.role !== 'incoming') {
      concerns.push({
        code: 'ROTATION_PROVIDER',
        phase: entry.phase,
        expected: 'legacy or incoming package',
        observed: entry.provider.role + '/' + entry.provider.symbol,
      });
    }
  }
  const observed = phases.filter(({ status }) => status === 'observed');
  const gaps = phases.filter(({ status }) => status === 'lost');
  const tookOver = observed.some((entry) => entry.phase > 1 && entry.provider.role === 'incoming');
  const handover = tookOver ? 'confirmed' : gaps.length ? 'unconfirmed' : 'pending';
  if (handover === 'pending') concerns.push({ code: 'HANDOVER_PENDING' });
  if (handover === 'unconfirmed') concerns.push({ code: 'HANDOVER_UNCONFIRMED' });
  let handed = false;
  for (const entry of observed) {
    if (entry.provider.role === 'incoming') handed = true;
    else if (handed) concerns.push({ code: 'HANDOVER_REVERTED', phase: entry.phase });
  }
  return {
    policy: 'vent-swap/1',
    outcome: concerns.length ? 'review' : 'accepted',
    handover,
    phases,
    concerns,
  };
}
