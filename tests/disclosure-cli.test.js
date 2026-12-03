import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scenario, chain, seal, publish } from './support.js';
import { canonical } from '../src/contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'src', 'cli.js');
const BANDS = [
  { label: 'low', from: 0, through: 500 },
  { label: 'high', from: 501, through: 100000 },
];

function runCli(folder, args, input) {
  const pubPath = join(folder, 'pubkey.hex');
  const docPath = join(folder, 'disclosure.json');
  writeFileSync(pubPath, input.publicKey);
  chmodSync(pubPath, 0o600);
  writeFileSync(docPath, canonical(input.envelope));
  chmodSync(docPath, 0o600);
  return spawnSync(process.execPath, [cli, 'verify-disclosure', pubPath, docPath, ...args],
    { encoding: 'utf8' });
}

test('air-gapped machine verifies a minimal disclosure with only the public key', t => {
  const folder = mkdtempSync(join(tmpdir(), 'fw-airgap-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const f = scenario(t, 2);
  for (const frame of chain(f, 2)) f.center.submit(frame);
  seal(f);
  const report = publish(f);
  f.apply('add-disclosure-group', { group: 'audit-team', label: '离线审核组' });
  f.apply('grant-disclosure', { group: 'audit-team', report: report.number,
    precision: 'bucketed', bands: BANDS });
  const issued = f.apply('issue-disclosure', { group: 'audit-team', report: report.number });
  const publicKey = f.apply('receipt-key').publicKey;

  const good = runCli(folder, [], { publicKey, envelope: issued.envelope });
  assert.equal(good.status, 0, good.stderr);
  const answer = JSON.parse(good.stdout);
  assert.equal(answer.valid, true);
  assert.equal(answer.disclosure.precision, 'bucketed');
  assert.equal(answer.disclosure.currentStatus, 'unknown-offline');
  assert.equal(answer.disclosure.checksum, report.checksum);

  // 离线材料被改动即签章失效，退出码非零
  const tampered = structuredClone(issued.envelope);
  tampered.value.body.metrics[0].value.sumBand = 'high';
  const bad = runCli(folder, [], { publicKey, envelope: tampered });
  assert.notEqual(bad.status, 0);
  assert.equal(JSON.parse(bad.stdout).valid, false);
});
