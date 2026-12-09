import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withBench, withSwapBench } from '../src/bench/build.js';
import { compareCases } from '../src/cases/compare.js';
import { coverage } from '../src/cases/coverage.js';
import { decodeCase, encodeCase, makeCase, makeSwapCase, Vault } from '../src/cases/vault.js';
import { captureRun } from '../src/capture/session.js';
import { captureSwap } from '../src/capture/swap.js';
import { attestSwap } from '../src/evidence/attest.js';
import { assessSwap, validateSwapCapture } from '../src/evidence/swap.js';

async function drill(scenario, condition = 'draft') {
  return withSwapBench((bench) => captureSwap(bench, scenario, condition));
}

function roles(capture, phase) {
  return capture.phases[phase - 1].sample.images.map(({ role }) => role).sort();
}

test('clean swap attributes each accepted phase to its artifact and confirms the handover', async () => {
  const capture = await drill('clean');
  assert.equal(capture.termination.code, 0);
  assert.deepEqual(validateSwapCapture(capture).map(({ phase }) => phase), [1, 2, 3]);
  assert.deepEqual(roles(capture, 1), ['controller', 'legacy']);
  assert.deepEqual(roles(capture, 2), ['controller', 'incoming', 'legacy']);
  assert.deepEqual(roles(capture, 3), ['controller', 'incoming', 'legacy']);
  const [baseline, overlap, handover] = capture.phases.map(({ sample }) => sample);
  assert.equal(baseline.provider.role, 'legacy');
  assert.equal(overlap.provider.role, 'legacy');
  assert.equal(handover.provider.role, 'incoming');
  assert.equal(overlap.provider.buildId, baseline.provider.buildId);
  assert.notEqual(handover.provider.buildId, baseline.provider.buildId);
  assert.equal(baseline.readings.duty, 69);
  assert.equal(overlap.readings.duty, 61);
  assert.equal(handover.readings.duty, 66);
  const verdict = assessSwap(capture, 'nursery', 'draft');
  assert.equal(verdict.outcome, 'accepted');
  assert.equal(verdict.handover, 'confirmed');
  assert.deepEqual(verdict.concerns, []);
  assert.deepEqual(verdict.phases.map((entry) => entry.provider.role), ['legacy', 'legacy', 'incoming']);
  assert.equal(verdict.phases[1].provider.sha256, overlap.images.find(({ role }) => role === 'legacy').sha256);
});

test('pending swap keeps observing the old strategy and never signs off on manifest presence', async () => {
  const capture = await drill('pending');
  assert.deepEqual(roles(capture, 2), ['controller', 'incoming', 'legacy']);
  const verdict = assessSwap(capture, 'nursery', 'draft');
  assert.equal(verdict.outcome, 'review');
  assert.equal(verdict.handover, 'pending');
  assert.deepEqual(verdict.concerns, [{ code: 'HANDOVER_PENDING' }]);
  assert.deepEqual(verdict.phases.map((entry) => entry.provider.role), ['legacy', 'legacy', 'legacy']);
  assert.deepEqual(capture.phases.map(({ sample }) => sample.readings.duty), [69, 61, 61]);
});

test('missed swap records the lost checkpoint, keeps proven phases and cannot confirm', async () => {
  const capture = await drill('missed');
  assert.deepEqual(capture.phases.map(({ status }) => status), ['observed', 'lost', 'observed']);
  const lost = capture.phases[1];
  assert.equal(lost.reason.code, 'SYMBOL');
  assert.match(lost.reason.message, /commissioned image/);
  assert.equal(capture.phases[2].sample.provider.role, 'legacy');
  const verdict = assessSwap(capture, 'nursery', 'draft');
  assert.equal(verdict.outcome, 'review');
  assert.equal(verdict.handover, 'unconfirmed');
  assert.deepEqual(verdict.concerns.map(({ code }) => code), ['PHASE_LOST', 'HANDOVER_UNCONFIRMED']);
  assert.deepEqual(verdict.phases.map((entry) => entry.status), ['observed', 'lost', 'observed']);
  assert.equal(verdict.phases[0].provider.role, 'legacy');
  assert.equal(verdict.phases[2].provider.role, 'legacy');
  assert.equal(verdict.phases[1].reason.code, 'SYMBOL');
});

test('sealed swap cases reopen, revalidate and attest against freshly built drill artifacts', async () => {
  await withSwapBench(async (bench) => {
    const clean = makeSwapCase({ id: 'sealed', site: 'nursery', condition: 'draft',
      scenario: 'clean', capture: await captureSwap(bench, 'clean', 'draft'), recordedAt: '2026-12-09T00:00:00.000Z' });
    assert.deepEqual(decodeCase(encodeCase(clean), 'sealed'), clean);
    const attestation = attestSwap(clean, bench);
    assert.equal(attestation.result, 'confirmed');
    assert.deepEqual(attestation.confirmedImages, ['controller', 'incoming', 'legacy']);
    const forged = structuredClone(clean);
    forged.verdict.handover = 'pending';
    assert.throws(() => encodeCase(forged), { code: 'EVIDENCE', message: /verdict/ });
    const misattributed = structuredClone(clean);
    misattributed.capture.phases[0].sample.provider.buildId =
      misattributed.capture.phases[2].sample.provider.buildId;
    assert.throws(() => encodeCase(misattributed), { code: 'EVIDENCE' });
    const renamed = structuredClone(clean);
    renamed.scenario = 'remote';
    assert.throws(() => encodeCase(renamed), { code: 'EVIDENCE', message: /Scenario/ });
    const tampered = JSON.parse(encodeCase(clean));
    tampered.body.scenario = 'pending';
    assert.throws(() => decodeCase(JSON.stringify(tampered), 'sealed'), { code: 'EVIDENCE', message: /seal/ });
  });
});

test('missed drill archives and attests the phases that were proven', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vent-swap-'));
  try {
    const vault = new Vault(join(root, 'archive'));
    const missed = await withSwapBench(async (bench) => {
      const body = makeSwapCase({ id: 'missed', site: 'nursery', condition: 'draft',
        scenario: 'missed', capture: await captureSwap(bench, 'missed', 'draft') });
      assert.equal(attestSwap(body, bench).result, 'confirmed');
      return body;
    });
    await vault.insert(missed);
    const reopened = await vault.get('missed');
    assert.deepEqual(reopened, missed);
    assert.equal(reopened.verdict.handover, 'unconfirmed');
    assert.equal(reopened.capture.phases[1].status, 'lost');
    const listing = await vault.list();
    assert.deepEqual(listing.items.map(({ id, outcome }) => [id, outcome]), [['missed', 'review']]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('standard queries keep their meaning when drill records share the store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vent-mixed-'));
  try {
    const vault = new Vault(join(root, 'archive'));
    const standard = await withBench(async (bench) =>
      makeCase({ id: 'standard', site: 'nursery', condition: 'normal', capture: await captureRun(bench, 'normal') }));
    const swap = await withSwapBench(async (bench) =>
      makeSwapCase({ id: 'swap', site: 'nursery', condition: 'draft', scenario: 'clean',
        capture: await captureSwap(bench, 'clean', 'draft') }));
    await vault.insert(standard);
    await vault.insert(swap);
    await assert.rejects(vault.insert({ ...swap, id: 'standard' }), { code: 'CONFLICT' });
    const listing = await vault.list();
    assert.deepEqual(listing.items.map(({ id, outcome }) => [id, outcome]),
      [['standard', 'accepted'], ['swap', 'accepted']]);
    const report = await coverage(vault, { anchor: 'standard' });
    assert.equal(report.disposition, 'incomplete');
    assert.deepEqual(report.excluded, [{ id: 'swap', reason: 'drill-record' }]);
    assert.equal(report.obligations.filter(({ disposition }) => disposition === 'covered').length, 1);
    await assert.rejects(coverage(vault, { anchor: 'swap' }), { code: 'INPUT' });
    assert.throws(() => compareCases(standard, swap), { code: 'INPUT' });
    assert.throws(() => compareCases(swap, standard), { code: 'INPUT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid swap requests are rejected before any capture runs', async () => {
  await withSwapBench(async (bench) => {
    await assert.rejects(captureSwap(bench, 'remote', 'draft'), { code: 'INPUT' });
    await assert.rejects(captureSwap(bench, 'clean', 'remote'), { code: 'INPUT' });
    await assert.rejects(captureSwap(bench, 'clean', 'draft', { timeoutMs: 0 }), { code: 'INPUT' });
    const capture = await captureSwap(bench, 'clean', 'normal');
    assert.equal(capture.phases.length, 3);
  });
  assert.throws(() => makeSwapCase({ id: 'bad', site: 'nursery', condition: 'draft', scenario: 'remote', capture: {} }),
    { code: 'INPUT' });
});
