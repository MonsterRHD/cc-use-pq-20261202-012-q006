import test from 'node:test';
import assert from 'node:assert/strict';
import { scenario, chain, seal, publish } from './support.js';
import { digest, canonical } from '../src/contract.js';
import { verifyOffline, deriveDocument } from '../src/reports/disclosure.js';

function code(expected) {
  return error => error.code === expected;
}

const BANDS = [
  { label: 'low', from: 0, through: 300 },
  { label: 'mid', from: 301, through: 900 },
  { label: 'high', from: 901, through: 100000 },
];

function setup(t, expected = 3) {
  const f = scenario(t, expected);
  for (const frame of chain(f, expected)) f.center.submit(frame);
  seal(f);
  const report = publish(f);
  const publicKey = f.apply('receipt-key').publicKey;
  return { f, report, publicKey };
}

test('two disclosures of one report: exact keeps plot aggregates, bucketed only bands and availability', t => {
  const { f, report, publicKey } = setup(t);
  f.apply('add-disclosure-group', { group: 'full-team', label: '精确口径组' });
  f.apply('add-disclosure-group', { group: 'coarse-team', label: '区间口径组' });

  f.apply('grant-disclosure', { group: 'full-team', report: report.number, precision: 'exact' });
  f.apply('grant-disclosure', { group: 'coarse-team', report: report.number,
    precision: 'bucketed', bands: BANDS });

  const exact = f.apply('issue-disclosure', { group: 'full-team', report: report.number });
  const bucket = f.apply('issue-disclosure', { group: 'coarse-team', report: report.number });

  // 精确口径：跨来源汇总的精确值，且不含单来源范围或证据
  const exactDoc = exact.envelope.value;
  const air = exactDoc.body.metrics.find(m => m.channel === 'air-index');
  assert.deepEqual(air.value, { count: 3, sum: 606, min: 201, max: 203 });
  assert.equal(exactDoc.report.checksum, report.checksum);
  const exactText = JSON.stringify(exactDoc);
  assert.ok(!exactText.includes('evidence'));
  assert.ok(!exactText.includes('assignments'));
  assert.ok(!exactText.includes('"source"'));

  // 区间口径：只有批准区间标签和可用性说明，无精确统计或单来源范围
  const bucketDoc = bucket.envelope.value;
  const bucketAir = bucketDoc.body.metrics.find(m => m.channel === 'air-index');
  assert.deepEqual(bucketAir.value, { count: 3, sumBand: 'mid', minBand: 'low', maxBand: 'low' });
  assert.equal(bucketDoc.body.availability.state, 'complete');
  const bucketText = canonical(bucketDoc);
  for (const forbidden of ['"sum":', '"min":', '"max":', 'amount', 'evidence', 'anomalies',
    'assignment', '"source"', 'seq', 'epoch']) {
    assert.ok(!bucketText.includes(forbidden), '低精度材料泄露字段 ' + forbidden);
  }
  // 无法从区间标签恢复精确读数
  assert.ok(!bucketText.includes('606'));
  assert.ok(!bucketText.includes('201'));

  // 两种材料都能在仅持公钥的离线审核机核验
  assert.equal(verifyOffline(publicKey, exact.envelope).valid, true);
  const offline = verifyOffline(publicKey, bucket.envelope);
  assert.equal(offline.valid, true);
  assert.equal(offline.disclosure.precision, 'bucketed');
  assert.equal(offline.disclosure.checksum, report.checksum);
  assert.equal(offline.disclosure.currentStatus, 'unknown-offline');
});

test('online verifier re-derives the redacted document from the original report, not just a claim', t => {
  const { f, report } = setup(t);
  f.apply('add-disclosure-group', { group: 'g', label: '组' });
  f.apply('grant-disclosure', { group: 'g', report: report.number, precision: 'exact' });
  const issued = f.apply('issue-disclosure', { group: 'g', report: report.number });

  const online = f.apply('verify-disclosure', { disclosure: issued.disclosure });
  assert.equal(online.valid, true);
  assert.equal(online.report, report.number);
  assert.equal(online.grantStillActive, true);

  // 独立审核方用同一确定性派生函数复算：给定原始报告与策略，文档唯一确定且与存稿逐字节一致
  const reportRow = f.center.store.sql.prepare('SELECT * FROM reports WHERE number=?').get(report.number);
  const grantRow = f.center.store.sql.prepare('SELECT * FROM disclosure_grants WHERE number=?')
    .get(issued.envelope ? f.apply('disclosures', { group: 'g' }).items[0].grant : 0);
  const stored = f.center.store.sql.prepare('SELECT * FROM disclosures WHERE number=?')
    .get(f.apply('disclosures', { group: 'g' }).items[0].number);
  const replayed = deriveDocument(JSON.parse(reportRow.summary), JSON.parse(grantRow.policy), reportRow);
  assert.equal(canonical(replayed), stored.document);
  assert.equal(digest(replayed), stored.document_hash);
  assert.equal(replayed.report.checksum, report.checksum);
});

test('narrowing a group stops new material at the old precision but historical signatures remain valid', t => {
  const { f, report, publicKey } = setup(t);
  f.apply('add-disclosure-group', { group: 'g', label: '受调整组' });
  const grant = f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: BANDS });
  const first = f.apply('issue-disclosure', { group: 'g', report: report.number });
  assert.equal(verifyOffline(publicKey, first.envelope).valid, true);

  // 收窄许可
  f.apply('revoke-disclosure-grant', { grant: grant.grant, note: '改为更粗口径' });
  assert.throws(
    () => f.apply('issue-disclosure', { group: 'g', report: report.number }),
    code('authorization'));

  // 历史签章仍可供有权复核方核验（离线有效，在线显示授权已不活跃）
  assert.equal(verifyOffline(publicKey, first.envelope).valid, true);
  const historical = f.apply('verify-disclosure', { disclosure: first.disclosure });
  assert.equal(historical.valid, true);
  assert.equal(historical.grantStillActive, false);
  assert.equal(historical.grantStatus, 'revoked');
  assert.equal(historical.historicalSignature, true);

  // 按新口径重新授权后可继续获得最新材料
  const coarse = [{ label: 'coarse', from: 0, through: 1000000 }];
  const grant2 = f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: coarse });
  assert.equal(grant2.status, 'active');
  const second = f.apply('issue-disclosure', { group: 'g', report: report.number });
  assert.equal(verifyOffline(publicKey, second.envelope).valid, true);
  assert.deepEqual(second.envelope.value.body.bands, coarse);
  // 旧材料依然可验
  assert.equal(verifyOffline(publicKey, first.envelope).valid, true);
});

test('low precision cannot recover exact readings through evidence lists, comparisons, or query entries', t => {
  const { f, report } = setup(t, 2);
  f.apply('add-disclosure-group', { group: 'g', label: '低精度组' });
  f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: BANDS });
  const issued = f.apply('issue-disclosure', { group: 'g', report: report.number });

  // 最小证明包内不存在任何可回溯单帧或单来源的入口或标识
  // （report.checksum 是绑定原始报告的摘要锚点，不是读数或来源范围，允许保留）
  const text = JSON.stringify(issued.envelope);
  for (const forbidden of ['receipt', 'evidence', 'envelope', 'packet', 'assignment',
    '"source"', 'seq', 'previous', 'head']) {
    assert.ok(!text.includes(forbidden), '最小证明包含受限入口 ' + forbidden);
  }
  // 离线核验器内置泄漏自检：手工塞入精确字段即判无效
  const tampered = structuredClone(issued.envelope);
  tampered.value.body.metrics[0].value = { count: 2, sum: 402, min: 201, max: 201 };
  assert.equal(verifyOffline(f.apply('receipt-key').publicKey, tampered).valid, false);

  // 管理端查询入口仍受本机私有边界保护，且不属于披露材料的一部分
  const observations = f.apply('observations', { assignment: 'morning' });
  assert.ok(observations.items.length > 0);
  assert.ok(!JSON.stringify(issued.envelope).includes('morning'));
});

test('overlapping reports with differing policies for one group go to pending review and cannot be issued', t => {
  const f = scenario(t, 2, { starts: 3000020, ends: 3000070 });
  f.at = 3000005;
  // 已有 morning 时段（station）；新增第二个采集端与时段，两者完全落在同一观测窗内
  f.add('second');
  f.assignment('evening', 'second', 2, { starts: 3000020, ends: 3000070 });
  f.at = 3000030;
  for (const frame of chain(f, 2)) f.center.submit(frame);
  for (const frame of chain(f, 2, { source: 'second', assignment: 'evening' })) f.center.submit(frame);
  f.at = 3000190;
  f.apply('sweep', {});
  const r1 = publish(f, { plot: 'north', starts: 3000010, ends: 3000080 });
  const r2 = publish(f, { plot: 'north', starts: 3000015, ends: 3000085 });
  assert.ok(r1.number !== r2.number);

  f.apply('add-disclosure-group', { group: 'g', label: '组合组' });
  const g1 = f.apply('grant-disclosure', { group: 'g', report: r1.number,
    precision: 'bucketed', bands: BANDS });
  assert.equal(g1.status, 'active');

  // 重叠窗口上的不同口径 -> 待核，无法确定时保留待核
  const g2 = f.apply('grant-disclosure', { group: 'g', report: r2.number, precision: 'exact' });
  assert.equal(g2.status, 'pending');
  assert.equal(g2.combination, 'pending-review');
  assert.throws(
    () => f.apply('issue-disclosure', { group: 'g', report: r2.number }),
    code('authorization'));

  // 核定驳回后，以相同口径重新授权即落在可披露组合内
  f.apply('review-disclosure-grant', { grant: g2.grant, decision: 'reject', note: '组合超出可披露范围' });
  const g3 = f.apply('grant-disclosure', { group: 'g', report: r2.number,
    precision: 'bucketed', bands: BANDS });
  assert.equal(g3.status, 'active');
  const issued = f.apply('issue-disclosure', { group: 'g', report: r2.number });
  assert.equal(verifyOffline(f.apply('receipt-key').publicKey, issued.envelope).valid, true);

  // 人工确认也可放行待核授权
  f.apply('add-disclosure-group', { group: 'h', label: '核定组' });
  f.apply('grant-disclosure', { group: 'h', report: r1.number, precision: 'exact' });
  const pending = f.apply('grant-disclosure', { group: 'h', report: r2.number,
    precision: 'bucketed', bands: BANDS });
  assert.equal(pending.status, 'pending');
  const confirmed = f.apply('review-disclosure-grant',
    { grant: pending.grant, decision: 'confirm', note: '复核确认组合安全' });
  assert.equal(confirmed.status, 'active');
  assert.ok(f.apply('issue-disclosure', { group: 'h', report: r2.number }));
});

test('a value outside approved bands is refused rather than silently coerced', t => {
  const { f, report } = setup(t);
  f.apply('add-disclosure-group', { group: 'tight', label: '窄区间组' });
  f.apply('grant-disclosure', { group: 'tight', report: report.number,
    precision: 'bucketed', bands: [{ label: 'tiny', from: 0, through: 10 }] });
  assert.throws(
    () => f.apply('issue-disclosure', { group: 'tight', report: report.number }),
    code('band'));
});

test('band policies must start at zero, be contiguous and uniquely labelled', t => {
  const { f, report } = setup(t);
  f.apply('add-disclosure-group', { group: 'g', label: '组' });
  assert.throws(() => f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: [{ label: 'a', from: 1, through: 10 }] }), code('band'));
  assert.throws(() => f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: [
      { label: 'a', from: 0, through: 10 }, { label: 'a', from: 11, through: 20 }] }), code('band'));
  assert.throws(() => f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: [
      { label: 'a', from: 0, through: 10 }, { label: 'b', from: 12, through: 20 }] }), code('band'));
  assert.throws(() => f.apply('grant-disclosure',
    { group: 'g', report: report.number, precision: 'exact', bands: BANDS }), code('band'));
  assert.throws(() => f.apply('grant-disclosure',
    { group: 'g', report: report.number, precision: 'bucketed' }), code('band'));
});

test('disclosure issuance requires an active grant and a live report', t => {
  const { f, report } = setup(t);
  f.apply('add-disclosure-group', { group: 'g', label: '组' });
  assert.throws(() => f.apply('issue-disclosure', { group: 'g', report: report.number }),
    code('authorization'));
  f.apply('grant-disclosure', { group: 'g', report: report.number, precision: 'exact' });
  f.apply('withdraw-report', { report: report.number, note: '撤下停止披露' });
  assert.throws(() => f.apply('issue-disclosure', { group: 'g', report: report.number }),
    code('report'));
});

test('closing a group revokes its open grants and full ledger inspection stays consistent', t => {
  const { f, report } = setup(t);
  f.apply('add-disclosure-group', { group: 'g', label: '停用组' });
  const grant = f.apply('grant-disclosure', { group: 'g', report: report.number, precision: 'exact' });
  f.apply('issue-disclosure', { group: 'g', report: report.number });
  f.apply('close-disclosure-group', { group: 'g', reason: '业务终止' });
  const grants = f.apply('disclosure-grants', { group: 'g' });
  assert.equal(grants.items.find(item => item.number === grant.grant).status, 'revoked');
  assert.throws(() => f.apply('issue-disclosure', { group: 'g', report: report.number }),
    code('authorization'));
  const inspection = f.apply('inspect');
  assert.equal(inspection.ok, true);
  assert.equal(inspection.counts.disclosureGroups, 1);
  assert.equal(inspection.counts.disclosures, 1);
});

test('tampering with a redacted document breaks offline and online verification', t => {
  const { f, report, publicKey } = setup(t);
  f.apply('add-disclosure-group', { group: 'g', label: '组' });
  f.apply('grant-disclosure', { group: 'g', report: report.number,
    precision: 'bucketed', bands: BANDS });
  const issued = f.apply('issue-disclosure', { group: 'g', report: report.number });

  const tampered = structuredClone(issued.envelope);
  tampered.value.body.metrics[0].value.sumBand = 'high';
  assert.equal(verifyOffline(publicKey, tampered).valid, false);

  // 直接篡改库内文档会被 inspect 捕获
  f.center.store.transaction(db => {
    const row = db.prepare('SELECT document FROM disclosures WHERE number=?').get(issued.disclosure);
    const doc = JSON.parse(row.document);
    doc.body.state = 'incomplete';
    db.prepare('UPDATE disclosures SET document=? WHERE number=?')
      .run(canonical(doc), issued.disclosure);
  });
  assert.equal(f.apply('inspect').ok, false);
  assert.ok(f.apply('inspect').findings.some(item => item.group === 'disclosure'));
});
