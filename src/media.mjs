/**
 * 呼叫内片段中继台账。
 *
 * 每个呼叫有一条源片段流（旧门口机 type18 音频，或便携终端 caption 片段），
 * 每条投递腿（服务席 / 住户端点 / 转接目标）维护自己的投递与确认状态。
 *
 * 状态分类（会话中必须可区分）：
 *  - waiting   已登记但尚未发出（链路中断 / 等待调度）
 *  - sent      已交给传输，尚未收到对方确认
 *  - confirmed 对方已确认（type19 / ack 事件），不重复投递、不重复见证
 *  - missing   超出设备公布的 buffer_chunks 或出现缺口，无法续上
 *  - blocked   收件资格已失效，按规则不再投递
 */

export const D = {
  WAITING: 'waiting',
  SENT: 'sent',
  CONFIRMED: 'confirmed',
  MISSING: 'missing',
  BLOCKED: 'blocked',
};

export function createMediaState() {
  return {
    /** chunk 序号 -> 源片段记录 */
    chunks: {},
    /** offerId(投递腿) -> 腿台账 */
    legs: {},
    /** 会话内明确交代过的续接问题 */
    notices: [],
  };
}

/**
 * 登记一个源片段。字幕同 chunk 的修订在 revisions 中递增保留，
 * 当前内容取到达过的最高 revision（迟到的旧修订不会回退当前内容）。
 */
export function ingestSourceChunk(media, input, at) {
  const { chunk, kind = 'audio', revision = null, text = null, pcmBytes = 0, durationMs = null } = input;
  const id = Number(chunk);
  let record = media.chunks[id];
  let created = false;
  let revised = false;
  if (!record) {
    record = { chunk: id, kind, durationMs, pcmBytes, revisions: [], current: null, firstAt: at };
    media.chunks[id] = record;
    created = true;
  }
  if (kind === 'caption') {
    const rev = Number(revision ?? 1);
    const existing = record.revisions.find((r) => r.revision === rev);
    if (existing) {
      existing.text = text ?? existing.text;
      existing.at = at;
    } else {
      record.revisions.push({ revision: rev, text, at });
      record.revisions.sort((a, b) => a.revision - b.revision);
    }
    const latest = record.revisions[record.revisions.length - 1];
    if (!record.current || latest.revision >= record.current.revision) {
      if (record.current && record.current.revision !== latest.revision) revised = true;
      record.current = { revision: latest.revision, text: latest.text };
    }
  } else {
    record.durationMs = durationMs ?? record.durationMs;
    record.pcmBytes = pcmBytes || record.pcmBytes;
    if (input.pcm_base64 != null) record.pcm_base64 = input.pcm_base64;
  }
  return { record, created, revised };
}

export function addMediaLeg(media, offerId, bufferChunks = null) {
  if (!media.legs[offerId]) {
    media.legs[offerId] = {
      offerId,
      bufferChunks: bufferChunks == null ? null : Number(bufferChunks),
      deliveries: {}, // chunk -> { status, attempts, at }
      acks: {}, // chunk -> { at }
      inheritedConfirmed: [],
    };
  }
  return media.legs[offerId];
}

export function enqueueDelivery(media, offerId, chunk, at, bufferChunks = null) {
  const leg = addMediaLeg(media, offerId, bufferChunks);
  const id = Number(chunk);
  if (!leg.deliveries[id]) {
    leg.deliveries[id] = { status: D.WAITING, attempts: 0, at };
  }
  return leg.deliveries[id];
}

export function markSent(media, offerId, chunk, at) {
  const leg = media.legs[offerId];
  if (!leg) return null;
  const id = Number(chunk);
  const d = leg.deliveries[id] ?? (leg.deliveries[id] = { status: D.WAITING, attempts: 0, at });
  if (d.status === D.CONFIRMED) return d; // 已确认内容绝不重发
  d.status = D.SENT;
  d.attempts += 1;
  d.at = at;
  return d;
}

/** 对方确认。返回 firstWitness：是否第一次为该腿见证接收（防重复见证）。 */
export function markAck(media, offerId, chunk, at) {
  const leg = media.legs[offerId];
  if (!leg) return { firstWitness: false, delivery: null };
  const id = Number(chunk);
  const firstWitness = !leg.acks[id];
  if (firstWitness) leg.acks[id] = { at };
  const d = leg.deliveries[id] ?? (leg.deliveries[id] = { status: D.SENT, attempts: 1, at });
  if (d.status !== D.CONFIRMED) d.status = D.CONFIRMED;
  d.at = at;
  return { firstWitness, delivery: d };
}

export function markBlocked(media, offerId, chunk, at, reason = 'eligibility-revoked') {
  const leg = media.legs[offerId];
  if (!leg) return;
  const id = Number(chunk);
  const d = leg.deliveries[id] ?? (leg.deliveries[id] = { status: D.WAITING, attempts: 0, at });
  if (d.status === D.CONFIRMED) return; // 已实际交付/确认的历史保留
  d.status = D.BLOCKED;
  d.reason = reason;
  d.at = at;
}

export function markMissing(media, offerId, chunk, at, reason = 'buffer-overflow') {
  const leg = media.legs[offerId];
  if (!leg) return;
  const id = Number(chunk);
  const d = leg.deliveries[id] ?? (leg.deliveries[id] = { status: D.WAITING, attempts: 0, at });
  if (d.status === D.CONFIRMED) return;
  d.status = D.MISSING;
  d.reason = reason;
  d.at = at;
}

export function addNotice(media, at, code, message, categories) {
  const notice = { at, code, message, categories: categories ?? {} };
  media.notices.push(notice);
  return notice;
}

/** 腿上已确认的 chunk（按序号） */
export function confirmedChunks(leg) {
  return Object.values(leg.deliveries)
    .filter((d) => d.status === D.CONFIRMED)
    .map((d) => Number(d.chunk ?? Object.keys(leg.deliveries).find((k) => leg.deliveries[k] === d)))
    .sort((a, b) => a - b);
}

/**
 * 同一条设备腿重连后的续发计划：
 * 已确认的不重发；未确认的连续片段按设备 buffer_chunks 上限保留，
 * 超出上限的最旧片段判为 missing 并要求会话内交代。
 */
export function reconnectResendPlan(media, offerId, at) {
  const leg = media.legs[offerId];
  if (!leg) return { send: [], missing: [], confirmed: [] };
  const confirmed = Object.entries(leg.deliveries)
    .filter(([, d]) => d.status === D.CONFIRMED)
    .map(([k]) => Number(k))
    .sort((a, b) => a - b);
  // 只有仍在等待/已发未确认的片段参与续发；missing/blocked 已是明确交代过的缺口
  const pending = Object.entries(leg.deliveries)
    .filter(([, d]) => d.status === D.WAITING || d.status === D.SENT)
    .map(([k]) => Number(k))
    .sort((a, b) => a - b);
  const limit = leg.bufferChunks;
  let missing = [];
  let send = pending;
  if (limit != null && pending.length > limit) {
    missing = pending.slice(0, pending.length - limit);
    send = pending.slice(pending.length - limit);
    for (const id of missing) {
      const d = leg.deliveries[id];
      if (d && d.status !== D.CONFIRMED) {
        d.status = D.MISSING;
        d.reason = 'buffer-overflow';
        d.at = at;
      }
    }
  }
  return { send, missing, confirmed };
}

/**
 * 终端切换/跨区移交的追赶计划（纯计算，不改动台账）：
 * 旧腿已确认的片段视为对方已经见证，直接继承，不重发、不重复见证；
 * 旧腿未确认的那一小段交给新腿，并按新终端 buffer_chunks 裁剪，
 * 接不上的部分标记 missing。
 */
export function planHandoff(media, fromOfferId, toOfferId, targetBufferChunks) {
  const from = media.legs[fromOfferId];
  if (!from) return { send: [], missing: [], inheritedConfirmed: [] };
  const inheritedConfirmed = [];
  const pending = [];
  for (const [key, d] of Object.entries(from.deliveries)) {
    const id = Number(key);
    if (d.status === D.CONFIRMED) inheritedConfirmed.push(id);
    else if (d.status === D.WAITING || d.status === D.SENT) pending.push(id);
  }
  pending.sort((a, b) => a - b);
  inheritedConfirmed.sort((a, b) => a - b);
  const limit = targetBufferChunks == null ? null : Number(targetBufferChunks);
  let missing = [];
  let send = pending;
  if (limit != null && pending.length > limit) {
    missing = pending.slice(0, pending.length - limit);
    send = pending.slice(pending.length - limit);
  }
  return { send, missing, inheritedConfirmed };
}

/** 把计划落到新腿台账（归约器重放时调用），不降级已有状态 */
export function applyHandoff(media, fromOfferId, toOfferId, targetBufferChunks, at) {
  const plan = planHandoff(media, fromOfferId, toOfferId, targetBufferChunks);
  const to = addMediaLeg(media, toOfferId, targetBufferChunks);
  for (const id of plan.inheritedConfirmed) {
    to.deliveries[id] = { status: D.CONFIRMED, attempts: 0, at, inherited: true };
    to.acks[id] = to.acks[id] ?? { at, inherited: true };
  }
  for (const id of plan.missing) {
    if (!to.deliveries[id] || to.deliveries[id].status !== D.CONFIRMED) {
      to.deliveries[id] = { status: D.MISSING, attempts: 0, at, reason: 'handoff-buffer-overflow' };
    }
  }
  for (const id of plan.send) {
    if (!to.deliveries[id]) to.deliveries[id] = { status: D.WAITING, attempts: 0, at };
  }
  return plan;
}

/** 兼容旧调用名：计算并应用 */
export function handoffCatchUp(media, fromOfferId, toOfferId, targetBufferChunks, at) {
  return applyHandoff(media, fromOfferId, toOfferId, targetBufferChunks, at);
}

/** 汇总一条腿/整个呼叫的三类计数，供操作者视图与审计 */
export function deliverySummary(media, offerId = null) {
  const legs = offerId ? [media.legs[offerId]].filter(Boolean) : Object.values(media.legs);
  const summary = { waiting: 0, sent: 0, confirmed: 0, missing: 0, blocked: 0 };
  for (const leg of legs) {
    for (const d of Object.values(leg.deliveries)) summary[d.status] = (summary[d.status] ?? 0) + 1;
  }
  return summary;
}
