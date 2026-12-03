import { record, id, integer, text, choose, canonical, digest, fail, array, selectPage, page } from '../contract.js';
import { missing } from '../persistence/database.js';
import { receipt, receiptPublic, verifyReceipt } from '../ingest/wire.js';

const PRECISIONS = ['exact', 'bucketed'];
const GRANT_STATUS = ['active', 'pending', 'revoked'];

function reportRow(db, number) {
  return missing(db.prepare('SELECT * FROM reports WHERE number=?').get(integer(number, '报告号', 1)), '没有对应报告');
}

function groupRow(db, code) {
  return missing(db.prepare('SELECT * FROM disclosure_groups WHERE code=?').get(id(code)), '没有对应业务组');
}

function grantRow(db, number) {
  return missing(db.prepare('SELECT * FROM disclosure_grants WHERE number=?').get(integer(number, '授权号', 1)), '没有对应授权');
}

export function addGroup(db, at, raw, journal) {
  record(raw, ['group', 'label']);
  const code = id(raw.group);
  const label = text(raw.label, '业务组名称');
  if (db.prepare('SELECT code FROM disclosure_groups WHERE code=?').get(code)) fail('exists', '业务组已登记');
  db.prepare('INSERT INTO disclosure_groups VALUES (?,?,?,NULL)').run(code, label, at);
  journal.append(db, at, 'disclosure-group-added', code, { label });
  return { group: code, label };
}

export function closeGroup(db, at, raw, journal) {
  record(raw, ['group', 'reason']);
  const row = groupRow(db, raw.group);
  const reason = text(raw.reason, '停用说明');
  if (row.closed !== null) return { group: row.code, changed: false };
  db.prepare('UPDATE disclosure_groups SET closed=? WHERE code=?').run(at, row.code);
  db.prepare("UPDATE disclosure_grants SET status='revoked',decided=?,note=? WHERE \"group\"=? AND status IN ('active','pending')")
    .run(at, '停用业务组，停止后续披露', row.code);
  journal.append(db, at, 'disclosure-group-closed', row.code, { reason });
  return { group: row.code, changed: true };
}

export function listGroups(db, raw) {
  record(raw, [], ['after', 'limit']);
  const { after, limit } = page(raw);
  const start = after === 0 ? '' : String(after);
  const rows = db.prepare('SELECT * FROM disclosure_groups WHERE code>? ORDER BY code LIMIT ?')
    .all(start, limit + 1);
  return selectPage(rows.map(row => ({
    code: row.code, label: row.label, created: row.created, closed: row.closed,
  })), limit, 'code');
}

function validateBands(raw) {
  const bands = array(raw, one => {
    record(one, ['label', 'from', 'through']);
    const label = text(one.label, '区间标签', 40);
    const from = integer(one.from, '区间下限', 0, 1000000000);
    const through = integer(one.through, '区间上限', from + 1, 1000000000);
    return { label, from, through };
  }, 32);
  if (bands[0].from !== 0) fail('band', '首个区间必须从零开始');
  const labels = new Set();
  for (let index = 0; index < bands.length; index++) {
    const band = bands[index];
    if (labels.has(band.label)) fail('band', '区间标签重复');
    labels.add(band.label);
    if (index > 0) {
      const previous = bands[index - 1];
      if (band.from !== previous.through + 1) fail('band', '区间必须连续且不重叠');
    }
  }
  return bands;
}

function buildPolicy(raw) {
  const precision = choose(raw.precision, PRECISIONS, '披露粒度');
  if (precision === 'exact') {
    if (raw.bands !== undefined) fail('band', '精确口径不接受区间');
    return { precision, bands: null };
  }
  if (raw.bands === undefined) fail('band', '区间口径须附批准区间');
  return { precision, bands: validateBands(raw.bands) };
}

function bandLabel(bands, amount) {
  const found = bands.find(band => amount >= band.from && amount <= band.through);
  if (!found) fail('band', '数值超出已批准区间，需先扩宽批准口径');
  return found.label;
}

function assignmentAvailability(summary) {
  const reasons = new Set();
  for (const assignment of summary.assignments) {
    for (const reason of assignment.reasons) reasons.add(reason);
  }
  return [...reasons].sort();
}

function metricReasons(summary, channel) {
  const reasons = new Set();
  for (const assignment of summary.assignments) {
    const channelEntry = assignment.channels.find(one => one.channel === channel);
    if (channelEntry) for (const reason of channelEntry.reasons) reasons.add(reason);
  }
  return [...reasons].sort();
}

// 确定性派生：精确口径只保留跨来源汇总，绝不带出单个来源的范围或证据。
function deriveExact(summary) {
  return {
    precision: 'exact',
    state: summary.state,
    availability: { state: summary.state, reasons: assignmentAvailability(summary) },
    metrics: summary.metrics.map(metric => ({
      channel: metric.channel,
      contributors: metric.contributors,
      usable: metric.usable,
      reasons: metricReasons(summary, metric.channel),
      value: metric.value === null ? null : {
        count: metric.value.count,
        sum: metric.value.sum,
        min: metric.value.min,
        max: metric.value.max,
      },
    })),
  };
}

function deriveBucketed(summary, bands) {
  return {
    precision: 'bucketed',
    bands: structuredClone(bands),
    state: summary.state,
    availability: { state: summary.state, reasons: assignmentAvailability(summary) },
    metrics: summary.metrics.map(metric => ({
      channel: metric.channel,
      contributors: metric.contributors,
      usable: metric.usable,
      reasons: metricReasons(summary, metric.channel),
      value: metric.value === null ? null : {
        count: metric.value.count,
        sumBand: bandLabel(bands, metric.value.sum),
        minBand: bandLabel(bands, metric.value.min),
        maxBand: bandLabel(bands, metric.value.max),
      },
    })),
  };
}

// 审核方可独立重放的派生函数：给定原始摘要与策略，唯一确定披露文档。
export function deriveDocument(summary, policy, report) {
  const body = policy.precision === 'exact'
    ? deriveExact(summary)
    : deriveBucketed(summary, policy.bands);
  return {
    format: 1,
    kind: 'report-disclosure',
    report: {
      number: report.number,
      revision: report.revision,
      plot: report.plot,
      starts: report.starts,
      ends: report.ends,
      created: report.created,
      status: report.status,
      checksum: report.checksum,
    },
    policyHash: digest(policy),
    body,
  };
}

function scopeOverlaps(report, other) {
  return report.plot === other.plot &&
    Math.max(report.starts, other.starts) < Math.min(report.ends, other.ends);
}

export function grant(db, at, raw, journal) {
  record(raw, ['group', 'report', 'precision'], ['bands', 'note']);
  const group = groupRow(db, raw.group);
  if (group.closed !== null) fail('closed', '业务组已停用');
  const report = reportRow(db, raw.report);
  if (report.status === 'withdrawn') fail('report', '报告已撤下，不能办理披露');
  const policy = buildPolicy(raw);
  const policyHash = digest(policy);
  const open = db.prepare("SELECT * FROM disclosure_grants WHERE \"group\"=? AND report=? AND status IN ('active','pending')")
    .get(group.code, report.number);
  if (open) fail('exists', '该业务组对此报告已有未了结授权');
  // 组合检查：同一业务组持有多个范围的报告时，重叠窗口上的不同口径必须人工核定。
  const others = db.prepare(`
    SELECT g.*, r.plot,r.starts,r.ends FROM disclosure_grants g JOIN reports r ON r.number=g.report
      WHERE g."group"=? AND g.status='active' ORDER BY g.number
  `).all(group.code);
  const conflict = others.find(other =>
    scopeOverlaps(report, other) && other.policy_hash !== policyHash);
  const status = conflict ? 'pending' : 'active';
  const note = raw.note === undefined ? null : text(raw.note, '授权说明', 500);
  const inserted = db.prepare(`
    INSERT INTO disclosure_grants("group",report,precision,bands,policy,policy_hash,status,created,decided,reviewed,note)
      VALUES(?,?,?,?,?,?,?,?,NULL,0,?)
  `).run(group.code, report.number, policy.precision,
    policy.bands === null ? null : canonical(policy.bands), canonical(policy), policyHash, status, at, note);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'disclosure-grant-decided', String(number), {
    group: group.code, report: report.number, precision: policy.precision, policyHash, status,
    reviewed: false,
  });
  return { grant: number, group: group.code, report: report.number, precision: policy.precision,
    policyHash, status, combination: conflict ? 'pending-review' : 'within-scope' };
}

export function reviewGrant(db, at, raw, journal) {
  record(raw, ['grant', 'decision', 'note']);
  const row = grantRow(db, raw.grant);
  const decision = choose(raw.decision, ['confirm', 'reject'], '核定结论');
  const note = text(raw.note, '核定说明', 500);
  if (row.status !== 'pending') fail('state', '授权不在待核状态');
  const status = decision === 'confirm' ? 'active' : 'revoked';
  db.prepare("UPDATE disclosure_grants SET status=?,decided=?,reviewed=?,note=? WHERE number=?")
    .run(status, at, decision === 'confirm' ? 1 : 0, note, row.number);
  journal.append(db, at, 'disclosure-grant-decided', String(row.number), {
    group: row.group, report: row.report, precision: row.precision,
    policyHash: row.policy_hash, status, reviewed: decision === 'confirm', note,
  });
  return { grant: row.number, status, decided: at };
}

export function revokeGrant(db, at, raw, journal) {
  record(raw, ['grant', 'note']);
  const row = grantRow(db, raw.grant);
  const note = text(raw.note, '收窄说明', 500);
  if (row.status === 'revoked') {
    if (row.note !== note) fail('closed', '授权已收窄且说明不可变');
    return { grant: row.number, changed: false, status: 'revoked' };
  }
  db.prepare("UPDATE disclosure_grants SET status='revoked',decided=?,note=? WHERE number=?")
    .run(at, note, row.number);
  journal.append(db, at, 'disclosure-grant-revoked', String(row.number), {
    group: row.group, report: row.report, precision: row.precision, policyHash: row.policy_hash, note,
  });
  return { grant: row.number, changed: true, status: 'revoked' };
}

export function listGrants(db, raw) {
  record(raw, [], ['group', 'status', 'after', 'limit']);
  const { after, limit } = page(raw);
  const group = raw.group === undefined ? null : id(raw.group);
  const status = raw.status === undefined ? null : choose(raw.status, GRANT_STATUS, '授权状态');
  const rows = db.prepare(`
    SELECT * FROM disclosure_grants WHERE number>?
      AND (? IS NULL OR "group"=?) AND (? IS NULL OR status=?) ORDER BY number LIMIT ?
  `).all(after, group, group, status, status, limit + 1);
  return selectPage(rows.map(row => ({
    number: row.number, group: row.group, report: row.report, precision: row.precision,
    bands: row.bands === null ? null : JSON.parse(row.bands),
    policyHash: row.policy_hash, status: row.status, created: row.created,
    decided: row.decided, reviewed: row.reviewed === 1, note: row.note,
  })), limit, 'number');
}

export function issue(db, at, raw, journal) {
  record(raw, ['group', 'report']);
  const group = groupRow(db, raw.group);
  const report = reportRow(db, raw.report);
  const grant = db.prepare(`
    SELECT * FROM disclosure_grants WHERE "group"=? AND report=? AND status='active'
      ORDER BY number DESC LIMIT 1
  `).get(group.code, report.number);
  if (!grant) fail('authorization', '没有有效授权，不能按该口径发出材料');
  if (report.status === 'withdrawn') fail('report', '报告已撤下，不能办理披露');
  // 发出前再次做组合检查：授权之后新增、且未经人工核定的重叠异口径会让组合无法确定。
  // 已经人工确认（reviewed=1）的授权代表核定结论，不再拦截发出。
  const others = db.prepare(`
    SELECT g.*, r.plot,r.starts,r.ends FROM disclosure_grants g JOIN reports r ON r.number=g.report
      WHERE g."group"=? AND g.status='active' AND g.reviewed=0 AND g.number<>? ORDER BY g.number
  `).all(group.code, grant.number);
  const selfReviewed = grant.reviewed === 1;
  const conflict = !selfReviewed && others.find(other =>
    scopeOverlaps(report, other) && other.policy_hash !== grant.policy_hash);
  if (conflict) fail('combination', '组合后的披露范围无法确定，授权保留待核');
  const policy = JSON.parse(grant.policy);
  const summary = JSON.parse(report.summary);
  if (digest(summary) !== report.checksum) fail('integrity', '报告摘要与签章不符');
  const document = deriveDocument(summary, policy, report);
  const documentHash = digest(document);
  const envelope = receipt(journal.secret, document);
  const inserted = db.prepare(`
    INSERT INTO disclosures("group",report,grant,precision,policy_hash,report_checksum,document,document_hash,proof,created)
      VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run(group.code, report.number, grant.number, grant.precision, grant.policy_hash,
    report.checksum, canonical(document), documentHash, envelope.proof, at);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'disclosure-issued', String(number), {
    group: group.code, report: report.number, grant: grant.number,
    precision: grant.precision, policyHash: grant.policy_hash, reportChecksum: report.checksum,
    documentHash,
  });
  return { disclosure: number, group: group.code, report: report.number,
    precision: grant.precision, policyHash: grant.policy_hash, documentHash, envelope };
}

export function listDisclosures(db, raw) {
  record(raw, [], ['group', 'report', 'after', 'limit']);
  const { after, limit } = page(raw);
  const group = raw.group === undefined ? null : id(raw.group);
  const report = raw.report === undefined ? null : integer(raw.report, '报告号', 1);
  const rows = db.prepare(`
    SELECT * FROM disclosures WHERE number>?
      AND (? IS NULL OR "group"=?) AND (? IS NULL OR report=?) ORDER BY number LIMIT ?
  `).all(after, group, group, report, report, limit + 1);
  return selectPage(rows.map(row => ({
    number: row.number, group: row.group, report: row.report, grant: row.grant,
    precision: row.precision, policyHash: row.policy_hash, reportChecksum: row.report_checksum,
    documentHash: row.document_hash, created: row.created,
  })), limit, 'number');
}

function storedEnvelope(db, number) {
  const row = missing(db.prepare('SELECT * FROM disclosures WHERE number=?')
    .get(integer(number, '披露号', 1)), '没有对应披露材料');
  return { row, envelope: { value: JSON.parse(row.document), proof: row.proof } };
}

export function fetchEnvelope(db, raw) {
  record(raw, ['disclosure']);
  return storedEnvelope(db, raw.disclosure).envelope;
}

// 在线核验：除签章外，还从原始报告重新派生文档，证明对应关系而非仅声明已脱敏。
export function verifyOnline(db, raw, journal) {
  record(raw, ['disclosure']);
  const { row, envelope } = storedEnvelope(db, raw.disclosure);
  const signature = verifyReceipt(receiptPublic(journal.secret), envelope);
  if (!signature) return { valid: false, reason: 'signature' };
  const report = reportRow(db, row.report);
  const grant = grantRow(db, row.grant);
  const policy = JSON.parse(grant.policy);
  const summary = JSON.parse(report.summary);
  const expected = deriveDocument(summary, policy, report);
  const derived = canonical(expected) === canonical(envelope.value);
  return {
    valid: derived && envelope.value.report.checksum === report.checksum &&
      envelope.value.policyHash === row.policy_hash,
    reason: derived ? null : 'derivation',
    disclosure: row.number,
    report: report.number,
    reportStatus: report.status,
    grantStatus: grant.status,
    grantStillActive: grant.status === 'active',
    historicalSignature: true,
    precision: row.precision,
  };
}

// 离线核验：只需中心 Ed25519 公钥与披露信封，不接触账本。
export function verifyOffline(publicKey, raw) {
  if (!verifyReceipt(publicKey, raw)) return { valid: false, reason: 'signature' };
  const value = record(raw.value, ['format', 'kind', 'report', 'policyHash', 'body']);
  integer(value.format, '格式', 1, 1);
  if (value.kind !== 'report-disclosure') return { valid: false, reason: 'kind' };
  const report = record(value.report, ['number', 'revision', 'plot', 'starts', 'ends',
    'created', 'status', 'checksum']);
  integer(report.number, '报告号', 1);
  integer(report.revision, '修订', 1);
  hashish(report.checksum);
  const body = record(value.body, ['precision', 'state', 'availability', 'metrics'], ['bands']);
  choose(body.precision, PRECISIONS, '披露粒度');
  if (body.precision === 'exact' && body.bands !== undefined) return { valid: false, reason: 'profile' };
  let bandLabels = null;
  if (body.precision === 'bucketed') {
    if (!Array.isArray(body.bands) || !body.bands.length) return { valid: false, reason: 'bands' };
    for (const band of body.bands) {
      if (typeof band.label !== 'string' || !Number.isSafeInteger(band.from) ||
        !Number.isSafeInteger(band.through) || band.through < band.from) return { valid: false, reason: 'bands' };
    }
    bandLabels = new Set(body.bands.map(band => band.label));
    for (const metric of body.metrics) {
      if (metric.value && ![metric.value.sumBand, metric.value.minBand, metric.value.maxBand]
        .every(label => bandLabels.has(label))) return { valid: false, reason: 'bands' };
    }
  }
  // 最小证明自检：低精度文档不得携带精确读数或单来源证据。
  // report.checksum 是绑定原始报告的摘要（非读数），属于必需的锚点。
  const serialized = canonical(value);
  if (body.precision === 'bucketed' &&
    /"(?:amount|evidence|anomalies|assignment|source|epoch|seq|sum|min|max)":/.test(serialized)) {
    return { valid: false, reason: 'leak' };
  }
  return {
    valid: true,
    disclosure: { report: report.number, revision: report.revision, plot: report.plot,
      scope: { starts: report.starts, ends: report.ends }, checksum: report.checksum,
      status: report.status, precision: body.precision, policyHash: value.policyHash,
      documentHash: digest(value), currentStatus: 'unknown-offline' },
  };
}

function hashish(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('value', '需要摘要值');
}

export function audit(db, events, journal) {
  const findings = [];
  const issue = (code, reason) => findings.push({ group: 'disclosure', code: String(code), reason });
  const publicKey = receiptPublic(journal.secret);

  for (const row of db.prepare('SELECT * FROM disclosure_groups ORDER BY code').all()) {
    const history = (events.get(row.code) ?? []).filter(e =>
      e.kind === 'disclosure-group-added' || e.kind === 'disclosure-group-closed');
    const added = history.find(e => e.kind === 'disclosure-group-added');
    if (!added || added.at !== row.created || added.details.label !== row.label) {
      issue(row.code, 'group'); continue;
    }
    const closed = history.find(e => e.kind === 'disclosure-group-closed');
    if ((closed?.at ?? null) !== row.closed) issue(row.code, 'group-closure');
  }

  for (const row of db.prepare('SELECT * FROM disclosure_grants ORDER BY number').all()) {
    const history = (events.get(String(row.number)) ?? [])
      .filter(e => e.kind === 'disclosure-grant-decided' || e.kind === 'disclosure-grant-revoked');
    if (!history.length) { issue(row.number, 'grant-event'); continue; }
    const first = history[0];
    if (first.kind !== 'disclosure-grant-decided' || first.details.group !== row.group ||
      first.details.report !== row.report || first.details.policyHash !== row.policy_hash ||
      first.details.precision !== row.precision) { issue(row.number, 'grant-binding'); continue; }
    // 授权收窄可由显式 revoke 事件或业务组停用（group-closed 级联）造成。
    const groupClosed = (events.get(row.group) ?? []).some(e => e.kind === 'disclosure-group-closed');
    const cascadeRevoked = groupClosed && row.status === 'revoked' && row.decided !== null &&
      row.note === '停用业务组，停止后续披露' && history.length === 1;
    const expectedStatus = (history.length > 1 || cascadeRevoked) ? 'revoked' : first.details.status;
    if (row.status !== expectedStatus) issue(row.number, 'grant-status');
    const confirmEvent = history.filter(e => e.kind === 'disclosure-grant-decided')
      .find(e => e.details.status === 'active' && e.details.reviewed === true);
    if ((row.reviewed === 1) !== Boolean(confirmEvent)) issue(row.number, 'grant-review');
    if (digest(JSON.parse(row.policy)) !== row.policy_hash) issue(row.number, 'policy');
    if (row.precision === 'bucketed' && row.bands === null) issue(row.number, 'bands');
    if (row.precision === 'exact' && row.bands !== null) issue(row.number, 'bands');
  }

  for (const row of db.prepare('SELECT * FROM disclosures ORDER BY number').all()) {
    const history = (events.get(String(row.number)) ?? []).filter(e => e.kind === 'disclosure-issued');
    if (history.length !== 1) { issue(row.number, 'disclosure-event'); continue; }
    const detail = history[0].details;
    const document = JSON.parse(row.document);
    if (detail.documentHash !== row.document_hash || digest(document) !== row.document_hash ||
      document.report.checksum !== row.report_checksum || document.policyHash !== row.policy_hash ||
      detail.grant !== row.grant || detail.group !== row.group || detail.report !== row.report) {
      issue(row.number, 'disclosure-binding');
    }
    if (!verifyReceipt(publicKey, { value: document, proof: row.proof })) {
      issue(row.number, 'signature');
    }
  }
  return findings;
}
