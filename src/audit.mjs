/**
 * 一次呼叫实际走向的事后核对报告。
 * 基于事件日志重放后的引擎投影 + 该呼叫的全部事件，输出分段时间线与投递台账。
 */
export function auditReport(engine, callKey) {
  const call = engine.getCall(callKey);
  if (!call) return { callKey, found: false };
  const events = engine.trail(callKey);
  const offers = call.offers.map((id) => engine.state.offers[id]).filter(Boolean).map((o) => ({
    id: o.id,
    endpoint: o.endpoint,
    purpose: o.purpose,
    mediaKind: o.mediaKind,
    status: o.status,
    eligibility: o.eligibility,
    reports: o.reports,
    bufferChunks: o.bufferChunks,
    delivery: summarizeLeger(call.media.legs[o.id]),
  }));

  const seatTimeline = events
    .filter((e) => ['call-answered', 'hold-requested', 'hold-confirmed', 'hold-confirm-timeout', 'hold-resumed', 'hold-resolution', 'seat-released', 'transfer-requested', 'transfer-confirmed', 'call-hungup', 'call-closed'].includes(e.type))
    .map((e) => ({ seq: e.seq, ts: e.ts, type: e.type, data: compact(e.data) }));

  const chunks = Object.values(call.media.chunks ?? {}).map((c) => ({
    chunk: c.chunk, kind: c.kind,
    revisions: c.revisions.map((r) => ({ revision: r.revision, text: r.text })),
    current: c.current, pcmBytes: c.pcmBytes, durationMs: c.durationMs,
  }));
  const outbound = Object.values(call.media.outboundChunks ?? {}).map((c) => ({
    chunk: c.chunk, pcmBytes: c.pcmBytes, durationMs: c.durationMs,
  }));

  return {
    found: true,
    callKey,
    identity: {
      terminal: call.terminalId,
      boot: call.boot,
      ring: call.ring,
      recipient: call.recipientId,
      recipientKnown: call.recipientKnown,
      site: call.siteId,
      originMedia: call.originMedia,
    },
    outcome: {
      status: call.status,
      answeredAt: call.answeredAt,
      connected: call.farDialogConfirmed,
      visitorPromptState: call.visitorPromptState,
      endedAt: call.endedAt,
      closeReason: call.closeReason,
      deadlineMissedAt: call.deadlineMissedAt,
      policyVersion: call.policyVersion,
    },
    redeliveries: call.redeliveries,
    seat: engine.seatView(),
    offers,
    chunks,
    outboundChunks: outbound,
    notices: call.notices,
    closeNotices: call.closeNotices,
    rejectedRevisions: engine.state.rejected.filter((r) => r.callKey === callKey),
    seatTimeline,
    eventCount: events.length,
    events: events.map((e) => ({ seq: e.seq, ts: e.ts, type: e.type })),
  };
}

function summarizeLeger(leg) {
  if (!leg) return null;
  const counts = { waiting: 0, sent: 0, confirmed: 0, missing: 0, blocked: 0 };
  const items = [];
  for (const [chunk, d] of Object.entries(leg.deliveries)) {
    counts[d.status] = (counts[d.status] ?? 0) + 1;
    items.push({ chunk: Number(chunk), status: d.status, attempts: d.attempts ?? 0, reason: d.reason ?? null, inherited: Boolean(d.inherited) });
  }
  return { bufferChunks: leg.bufferChunks, counts, items: items.sort((a, b) => a.chunk - b.chunk) };
}

function compact(data) {
  const out = {};
  for (const [k, v] of Object.entries(data ?? {})) {
    if (['call', 'conversation', 'policy', 'catchUp', 'summary'].includes(k)) continue;
    if (typeof v === 'object' && v !== null) {
      if (Array.isArray(v)) out[k] = v.length > 8 ? `[${v.length} items]` : v;
      else out[k] = '[object]';
    } else out[k] = v;
  }
  return out;
}

export function renderAuditText(report) {
  if (!report.found) return `未找到呼叫 ${report.callKey}`;
  const lines = [];
  const id = report.identity;
  lines.push(`呼叫核对 ${report.callKey}`);
  lines.push(`  来源终端=${id.terminal} boot=${id.boot} ring=${id.ring} 地点=${id.site} 媒体=${id.originMedia}`);
  lines.push(`  收件人=${id.recipient}${id.recipientKnown ? '' : '（名册外）'} 补报次数=${report.redeliveries.length}`);
  const o = report.outcome;
  lines.push(`  结局=${o.status} 人工应答=${Boolean(o.answeredAt)} 真实接通=${o.connected} 访客提示=${o.visitorPromptState} 策略版本=v${o.policyVersion}`);
  if (o.closeReason) lines.push(`  结案原因=${o.closeReason}`);
  lines.push('  路由腿实际走向:');
  for (const offer of report.offers) {
    const d = offer.delivery?.counts ?? {};
    lines.push(`    - ${offer.purpose} -> ${offer.endpoint} [${offer.status}] 能力=${offer.mediaKind}`);
    lines.push(`      资格: ${offer.eligibility?.eligible !== false ? '成立' : '失效'} ${offer.eligibility?.reason ?? ''}`);
    if (offer.reports.length) lines.push(`      回报: ${offer.reports.map((r) => r.kind).join(' -> ')}`);
    if (offer.delivery) lines.push(`      片段台账: 等待=${d.waiting ?? 0} 已发=${d.sent ?? 0} 已确认=${d.confirmed ?? 0} 缺失=${d.missing ?? 0} 阻断=${d.blocked ?? 0} (缓冲上限=${offer.delivery.bufferChunks ?? '未公布'})`);
  }
  if (report.notices.length) {
    lines.push('  会话交代/通知:');
    for (const n of report.notices) lines.push(`    * [${n.code ?? 'notice'}] ${n.message ?? n.text}`);
  }
  if (report.rejectedRevisions.length) {
    lines.push('  被拒绝的迟到修订:');
    for (const r of report.rejectedRevisions) lines.push(`    * chunk=${r.chunk} rev=${r.revision} 原因=${r.reason}`);
  }
  lines.push('  关键时间线:');
  for (const e of report.seatTimeline) lines.push(`    ${e.seq.toString().padStart(4)} ${new Date(e.ts).toISOString()} ${e.type} ${JSON.stringify(e.data)}`);
  return lines.join('\n');
}
