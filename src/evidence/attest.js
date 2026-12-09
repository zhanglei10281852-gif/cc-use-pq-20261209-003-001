import { hex, symbolByName } from '../binary/elf.js';
import { codeAt, parseInventory, SWAP_SYMBOLS } from '../binary/inventory.js';

function finding(status, role, expected, observed, phase) {
  const entry = { status, role, expected, observed };
  if (phase !== undefined) entry.phase = phase;
  return entry;
}

function sameContents(recorded, current) {
  return current && recorded.buildId === current.elf.buildId && recorded.sha256 === current.sha256;
}

function mapOffset(provider, artifact, mappings) {
  const pointer = BigInt(provider.relative);
  const { offset, width } = codeAt(artifact, pointer);
  const bias = BigInt(mappings.bias);
  const virtual = bias + pointer;
  const map = mappings.mappings.find((range) => range.permissions[2] === 'x' &&
    BigInt(range.start) <= virtual && virtual + width <= BigInt(range.end));
  if (!map) return null;
  return {
    expected: hex(offset),
    observed: hex(BigInt(map.offset) + virtual - BigInt(map.start)),
  };
}

function confirmImages(recorded, inventory, confirmed, findings) {
  for (const image of recorded) {
    if (confirmed.includes(image.role)) continue;
    const artifact = inventory.get(image.role);
    if (!sameContents(image, artifact)) {
      findings.push(finding('image-mismatch', image.role,
        artifact ? { buildId: artifact.elf.buildId, sha256: artifact.sha256 } : null,
        { buildId: image.buildId, sha256: image.sha256 }));
    } else {
      confirmed.push(image.role);
    }
  }
}

function attestSample(sample, inventory, confirmed, findings) {
  if (confirmed.includes('controller')) {
    const controller = inventory.get('controller');
    const symbol = symbolByName(controller.elf, 'live_state', 'object');
    if (sample.frame.relative !== hex(symbol.address)) {
      findings.push(finding('frame-offset-mismatch', 'controller', hex(symbol.address),
        sample.frame.relative, sample.phase));
    }
  }
  const { role, symbol, relative, entry } = sample.provider;
  if (!confirmed.includes(role)) return;
  const artifact = inventory.get(role);
  const expectedSymbol = artifact.elf.symbols.find((candidate) =>
    candidate.type === 'function' && candidate.name === symbol && hex(candidate.address) === relative);
  if (!expectedSymbol) {
    findings.push(finding('symbol-mismatch', role, 'named function at recorded image address',
      { symbol, relative }, sample.phase));
    return;
  }
  const expectedEntry = codeAt(artifact, expectedSymbol.address).bytes.toString('hex');
  if (expectedEntry !== entry) {
    findings.push(finding('entry-mismatch', role, expectedEntry, entry, sample.phase));
  }
  const attribution = mapOffset(sample.provider, artifact, sample.images.find((image) => image.role === role));
  if (!attribution || attribution.expected !== attribution.observed) {
    findings.push(finding('file-offset-mismatch', role, attribution?.expected ?? null,
      attribution?.observed ?? null, sample.phase));
  }
}

function report(id, confirmed, findings) {
  return {
    id,
    grounds: 'commissioned artifact bytes',
    result: findings.length ? 'unconfirmed' : 'confirmed',
    confirmedImages: confirmed.sort(),
    findings,
  };
}

export function attestCase(body, bench) {
  const inventory = new Map(parseInventory(bench).map((artifact) => [artifact.role, artifact]));
  const findings = [];
  const confirmed = [];
  confirmImages(body.capture.samples[0].images, inventory, confirmed, findings);
  for (const sample of body.capture.samples) attestSample(sample, inventory, confirmed, findings);
  return report(body.id, confirmed, findings);
}

export function attestSwap(body, bench) {
  const inventory = new Map(parseInventory(bench, SWAP_SYMBOLS).map((artifact) => [artifact.role, artifact]));
  const findings = [];
  const confirmed = [];
  const samples = body.capture.phases.filter(({ status }) => status === 'observed').map(({ sample }) => sample);
  const recorded = new Map();
  for (const sample of samples) {
    for (const image of sample.images) if (!recorded.has(image.role)) recorded.set(image.role, image);
  }
  confirmImages([...recorded.values()], inventory, confirmed, findings);
  for (const sample of samples) attestSample(sample, inventory, confirmed, findings);
  return report(body.id, confirmed, findings);
}
