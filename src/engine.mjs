import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DEFAULT_POLICY, policyWith } from './policy.mjs';
import { routeKey } from './directory.mjs';
import {
  createMediaState,
  ingestSourceChunk,
  markAck,
  markBlocked,
  markMissing,
  markSent,
  addNotice,
  applyHandoff,
  planHandoff,
  reconnectResendPlan,
  enqueueDelivery,
} from './media.mjs';
import { advisor } from './advisor.mjs';

const id = (prefix) => `${prefix}-${randomUUID().slice(0, 8)}`;
const CALL_ACTIVE = ['incoming', 'awaiting-answer', 'answered', 'connected', 'held', 'deadline-missed'];

export class Engine extends EventEmitter {
  constructor({ directory, journal, now = () => Date.now(), policy = null } = {}) {
    super();
    this.directory = directory;
    this.journal = journal ?? { events: [], append(type, data, ts) { const e = { seq: this.events.length + 1, ts, type, data }; this.events.push(e); return e; } };
    this.now = now;
    this.state = initialState(directory, policy);
    for (const event of this.journal.events) reduce(this.state, event);
  }

  // ---------- 事件提交 / 重放 ----------
  commit(type, data, at = this.now()) {
    const event = this.journal.append(type, data, at);
    reduce(this.state, event);
    this.emit('event', event);
    return event;
  }

  // ---------- 查询 ----------
  getCall(key) {
    return this.state.calls[key] ?? null;
  }

  findCallByRing(terminalId, boot, ring) {
    const key = callKey(terminalId, boot, ring);
    return this.state.calls[key] ?? this.state.calls[callKey(terminalId, 'unknown', ring)] ?? null;
  }

  snapshot(now = this.now()) {
    const calls = Object.values(this.state.calls).map((call) => this.callView(call, now));
    return {
      now,
      shift: this.state.shift,
      policy: this.state.policy,
      pendingPolicy: this.state.pendingPolicy,
      seat: this.seatView(),
      links: this.linkSnapshot(),
      devices: Object.values(this.state.devices).map((d) => ({
        id: d.id, location: d.location, transport: d.transport, online: d.online,
        boot: d.boot, features: d.features, bufferChunks: d.bufferChunks, lastSeenAt: d.lastSeenAt,
        canConfirmDialog: this.directory?.canConfirmDialog(d.id) ?? Boolean(d.features?.includes('media-ack')),
      })),
      calls: calls.sort((a, b) => b.firstAt - a.firstAt),
      offers: Object.values(this.state.offers).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100),
      rejections: this.state.rejected.slice(-20),
      stats: this.state.stats,
    };
  }

  seatView() {
    const seat = this.state.seat;
    if (!seat) return null;
    const conv = seat.conversationId ? this.state.conversations[seat.conversationId] : null;
    return { ...seat, conversation: conv ? this.convView(conv) : null };
  }

  convView(conv) {
    const call = this.state.calls[conv.callKey];
    return {
      ...conv,
      hold: conv.hold ?? null,
      callStatus: call?.status,
      responderOffer: conv.responderOfferId ? this.state.offers[conv.responderOfferId] : null,
    };
  }

  linkSnapshot() {
    const names = this.directory?.linkNames?.() ?? Object.keys(this.state.links);
    return names.map((name) => ({ name, up: this.state.links[name] !== false }));
  }

  callView(call, now = this.now()) {
    const adv = advisor(call, this.state, this.directory, now);
    const mediaSummary = summarizeMedia(call.media);
    mediaSummary.notices = call.notices.length;
    return {
      ...call,
      media: undefined,
      mediaSummary,
      notices: call.notices,
      advisor: adv,
      offers: call.offers.map((oid) => this.state.offers[oid]).filter(Boolean),
    };
  }

  trail(callKey) {
    return this.journal.events.filter(
      (e) => e.data?.callKey === callKey || e.data?.call?.key === callKey,
    );
  }

  // ---------- 设备接入 ----------
  handleDeviceLogin({ connId, terminal, boot, tick_ms = null, features = [], buffer_chunks = null, transport = 'tcp', remote = null }) {
    const at = this.now();
    const def = this.directory?.getTerminal(terminal);
    const ev = this.commit('device-login', {
      connId, terminalId: terminal, boot: boot ?? null, tickMs: tick_ms,
      features: features ?? [], bufferChunks: buffer_chunks ?? def?.buffer_chunks ?? null,
      transport, remote, at,
    }, at);
    // 重连后：为该终端上未结束呼叫的腿做续发计划
    this.#reconcileTerminal(terminal, at);
    return ev;
  }

  handleConnectionClose({ connId }) {
    const conn = this.state.conns[connId];
    if (!conn) return;
    this.commit('device-disconnected', { connId, terminalId: conn.terminalId, at: this.now() });
  }

  /** 旧门口机 type16 本地按铃（可能是重连后的过期补报，仍带原 ring） */
  handleLegacyRing(frame, { connId } = {}) {
    const conn = connId ? this.state.conns[connId] : null;
    const boot = frame.boot ?? conn?.boot ?? null;
    return this.#ingestRing({
      terminalId: frame.terminal ?? conn?.terminalId,
      boot,
      ring: frame.ring,
      recipientId: frame.recipient,
      tickMs: frame.tick_ms,
      connId: connId ?? null,
      transport: 'tcp',
      answerDeadlineMs: frame.answer_deadline_ms ?? frame.deadline_ms ?? null,
      raw: frame,
    });
  }

  /** 便携终端 HTTP 提交：hello / ring / caption / report / ack / hangup */
  handlePortableEvent(event) {
    const at = this.now();
    const deviceId = event.device;
    if (!deviceId) throw new Error('便携事件缺少 device');
    if (event.kind === 'hello') {
      return this.handleDeviceLogin({
        connId: `http:${deviceId}`, terminal: deviceId, boot: event.boot, tick_ms: event.tick_ms,
        features: event.features, buffer_chunks: event.buffer_chunks, transport: 'http',
      });
    }
    // HTTP 侧每次事件都刷新设备在线记录
    this.commit('device-seen', { terminalId: deviceId, boot: event.boot ?? null, transport: 'http', at });
    if (event.kind === 'ring') {
      return this.#ingestRing({
        terminalId: deviceId, boot: event.boot ?? null, ring: event.ring,
        recipientId: event.recipient, tickMs: event.tick_ms, connId: `http:${deviceId}`,
        transport: 'http',
        answerDeadlineMs: event.answer_deadline_ms ?? event.deadline_ms ?? null,
        raw: event,
      });
    }
    if (event.kind === 'caption') {
      return this.#handleCaption(event, at);
    }
    if (event.kind === 'report') {
      return this.handleOfferReport({
        terminalId: deviceId, ring: event.ring, offer: event.offer,
        kind: event.reportKind ?? event.report ?? event.subkind ?? event.kindName,
        tickMs: event.tick_ms,
      });
    }
    if (event.kind === 'ack') {
      return this.handleChunkAck({ terminalId: deviceId, ring: event.ring, offer: event.offer, chunk: event.chunk });
    }
    if (event.kind === 'hangup') {
      return this.handleDeviceHangup({ terminalId: deviceId, ring: event.ring, tick_ms: event.tick_ms });
    }
    return { ignored: true, kind: event.kind };
  }

  // ---------- 按铃去重与路由 ----------
  #ingestRing({ terminalId, boot, ring, recipientId, tickMs, connId, transport, answerDeadlineMs, raw }) {
    const at = this.now();
    if (!terminalId || !ring) throw new Error('按铃缺少 terminal/ring');
    const key = callKey(terminalId, boot, ring);
    const existing = this.state.calls[key] ?? this.state.calls[callKey(terminalId, 'unknown', ring)];
    if (existing) {
      this.commit('ring-redelivered', { callKey: existing.key, connId, tickMs, transport, at });
      return { call: this.getCall(existing.key), redelivered: true };
    }
    const def = this.directory?.getTerminal(terminalId);
    const originMedia = transport === 'http'
      ? 'caption'
      : def?.modes?.includes('audio') === false && def?.modes?.includes('caption')
        ? 'caption'
        : 'audio';
    const policy = { ...this.state.policy };
    const deadlineMs = answerDeadlineMs
      ?? (originMedia === 'caption' ? policy.captionAnswerMs : policy.audioAnswerMs);
    const call = {
      key, terminalId, boot: boot ?? null, ring, recipientId: recipientId ?? null,
      recipientKnown: recipientId ? Boolean(this.directory?.getPerson(recipientId)) : false,
      siteId: this.directory?.siteOfTerminal(terminalId) ?? null,
      originMedia,
      firstAt: at, lastAt: at,
      redeliveries: [],
      status: 'incoming',
      answerDeadlineAt: deadlineMs ? at + deadlineMs : null,
      answerDeadlineMs: deadlineMs ?? null,
      deadlineMissedAt: null,
      policy, policyVersion: policy.version,
      answeredAt: null,
      conversationId: null,
      offers: [],
      visitorOfferId: null, deskOfferId: null,
      visitorPromptState: 'none', farDialogConfirmed: false,
      holdState: 'none',
      media: createMediaState(),
      notices: [],
      closeNotices: {},
      endedAt: null, closeReason: null,
      rawSample: raw ? { tick_ms: tickMs } : null,
    };
    this.commit('ring-received', { call }, at);

    // 1) 访客/来源腿（同一物理呼叫的固定一侧，重连/转接都复用）
    const visitorOffer = this.#addOffer(call, {
      endpoint: terminalId, purpose: 'visitor-leg', mediaKind: originMedia,
      capability: originMedia, eligibility: { eligible: true, reason: '来源设备本身' },
      status: 'created',
    });
    this.#sendCommand({
      terminalId, frameType: 3, payload: { ring, offer: visitorOffer.id, action: 'ring-ack', text: '物业服务点已收到呼叫' },
      callKey: key, offerId: visitorOffer.id,
    });

    // 2) 服务席待处理提醒（仅可见，不代表获准接收留言；人工 answer 才授权）
    const seatTerminal = this.state.seat.terminalId;
    const deskOffer = this.#addOffer(call, {
      endpoint: seatTerminal, purpose: 'desk-answer', mediaKind: originMedia,
      capability: 'audio', eligibility: { eligible: true, reason: '物业接听席' },
      status: 'created',
    });
    this.commit('call-links', { callKey: key, visitorOfferId: visitorOffer.id, deskOfferId: deskOffer.id }, at);

    // 3) 住户偏好路由（按当前资格 + 能力 + 链路）
    this.#routeResidentRoutes(call, at, 'initial-ring');
    return { call: this.getCall(key), redelivered: false };
  }

  #routeResidentRoutes(call, at, reason) {
    if (!call.recipientId || !this.directory?.getPerson(call.recipientId)) return [];
    const candidates = this.directory.candidateRoutes(call.recipientId, {
      overrides: this.state.preferences,
      addedRoutes: this.state.addedRoutes,
    });
    const created = [];
    for (const c of candidates) {
      // 同一端点+用途已有 offer（含历史）则不重复开腿
      const exists = call.offers.some((oid) => {
        const o = this.state.offers[oid];
        return o.endpoint === c.endpoint && o.purpose === c.purpose;
      });
      if (exists) continue;
      if (!c.usable) {
        this.commit('route-skipped', {
          callKey: call.key, endpoint: c.endpoint, purpose: c.purpose,
          reason: !c.eligible ? 'preference-ineligible' : !c.capabilityOk ? 'capability-missing' : 'mode-mismatch',
          detail: c.preferenceReason, at,
        }, at);
        continue;
      }
      const offer = this.#addOffer(call, {
        endpoint: c.endpoint,
        purpose: c.purpose === 'in-person-notice' ? 'notice' : `resident-${c.purpose}`,
        mediaKind: c.purpose === 'caption' ? 'caption' : c.purpose === 'audio' ? 'audio' : 'notice',
        capability: c.requiredCapability,
        eligibility: { eligible: true, reason: c.preferenceReason ?? '名册默认偏好', overrideAt: c.overrideAt },
        status: 'created',
      });
      created.push(offer);
      if (c.purpose === 'in-person-notice') {
        // 仅通知路由：不投递呼叫内容，只在代接后发一条到场通知
        continue;
      }
      this.#dispatchOffer(call, offer, at, 'route-offer');
    }
    return created;
  }

  #addOffer(call, fields, at = this.now()) {
    const offer = {
      id: id('offer'), callKey: call.key,
      reports: [], createdAt: at, updatedAt: at,
      bufferChunks: this.state.devices[fields.endpoint]?.bufferChunks ?? this.directory?.getTerminal(fields.endpoint)?.buffer_chunks ?? null,
      ...fields,
    };
    this.commit('offer-created', { offer }, at);
    // call.offers 由 reducer 统一追加（重放时同样成立）
    return this.state.offers[offer.id];
  }

  #linkReadyFor(call, endpoint) {
    const targetSite = this.directory?.siteOfTerminal(endpoint);
    if (!targetSite || !call.siteId || targetSite === call.siteId) return true;
    const a = this.directory.linkNameForSite(call.siteId);
    const b = this.directory.linkNameForSite(targetSite);
    return this.state.links[a] !== false && this.state.links[b] !== false;
  }

  #dispatchOffer(call, offer, at, action = 'route-offer', extra = {}) {
    if (['revoked', 'cancelled', 'dialog-open', 'confirmed'].includes(offer.status)) return;
    if (!this.#preferenceAllows(offer)) {
      this.#revokeOffer(offer.id, 'preference-ineligible-at-dispatch', at);
      return;
    }
    if (!this.#linkReadyFor(call, offer.endpoint)) {
      this.commit('offer-awaiting-link', { offerId: offer.id, callKey: call.key, at }, at);
      return;
    }
    this.commit('offer-dispatched', { offerId: offer.id, callKey: call.key, at }, at);
    this.#sendCommand({
      terminalId: offer.endpoint,
      frameType: 3,
      payload: {
        ring: call.ring, offer: offer.id, action,
        purpose: offer.purpose,
        text: extra.text ?? `呼叫 ${call.ring} 的${offer.purpose}接入请求`,
        deadline_ms: extra.deadlineMs ?? null,
        ...extra.payload,
      },
      callKey: call.key, offerId: offer.id,
    });
  }

  #preferenceAllows(offer) {
    // 运行期偏好覆盖（键为 endpoint#purpose；resident-* 用途归并到原始 purpose）
    const purpose = offer.purpose.startsWith('resident-') ? offer.purpose.slice('resident-'.length) : offer.purpose;
    for (const [personId, prefMap] of Object.entries(this.state.preferences)) {
      const call = this.state.calls[offer.callKey];
      if (call?.recipientId !== personId) continue;
      const override = prefMap[routeKey({ endpoint: offer.endpoint, purpose })]
        ?? prefMap[`${offer.endpoint}#${offer.purpose}`];
      if (override && override.eligible === false) return false;
    }
    return true;
  }

  #sendCommand({ terminalId, frameType, payload, callKey = null, offerId = null, ref = null }) {
    const cmdId = id('cmd');
    const at = this.now();
    this.commit('device-command', {
      cmdId, terminalId, frameType, payload, callKey, offerId, ref,
      status: 'queued', at,
    }, at);
    return this.state.commands[cmdId];
  }

  commandSent(cmdId, connId = null) {
    const cmd = this.state.commands[cmdId];
    if (!cmd || cmd.status === 'sent') return;
    this.commit('command-sent', { cmdId, connId, at: this.now() });
  }

  commandReturned(cmdId) {
    const cmd = this.state.commands[cmdId];
    if (!cmd || cmd.status !== 'queued') return;
    this.commit('command-returned', { cmdId, at: this.now() });
  }

  drainHttpCommands(terminalId) {
    const queued = Object.values(this.state.commands).filter(
      (c) => c.terminalId === terminalId && c.status === 'queued',
    );
    return queued.map((cmd) => {
      this.commandReturned(cmd.cmdId);
      return { frameType: cmd.frameType, payload: cmd.payload, cmdId: cmd.cmdId };
    });
  }

  queuedCommandsFor(terminalId) {
    return Object.values(this.state.commands).filter(
      (c) => c.terminalId === terminalId && c.status === 'queued',
    );
  }

  // ---------- 提示回报 / 确认 ----------
  handleOfferReport({ terminalId = null, ring = null, offer: offerId = null, kind, tickMs = null }) {
    const at = this.now();
    let offer = offerId ? this.state.offers[offerId] : null;
    if (!offer && ring && terminalId) {
      const call = this.findCallByRing(terminalId, this.state.conns[`http:${terminalId}`]?.boot ?? null, ring);
      if (call) offer = call.offers.map((oid) => this.state.offers[oid]).find((o) => o.status !== 'cancelled');
    }
    if (!offer) {
      this.commit('report-unmatched', { terminalId, ring, offerId, kind, at }, at);
      return { matched: false };
    }
    this.commit('offer-report', { offerId: offer.id, kind, tickMs, at }, at);
    const call = this.state.calls[offer.callKey];

    if (kind === 'displayed') {
      if (offer.purpose === 'visitor-leg') call.visitorPromptState = 'displayed';
    } else if (kind === 'accepted') {
      this.#onOfferAccepted(offer, call, at);
    } else if (kind === 'dialog-open') {
      call.farDialogConfirmed = true;
      call.visitorPromptState = offer.purpose === 'visitor-leg' ? 'dialog-open' : call.visitorPromptState;
      if (call.status !== 'ended') {
        call.status = 'connected';
        const conv = call.conversationId ? this.state.conversations[call.conversationId] : null;
        if (conv && conv.phase === 'connecting') conv.phase = 'live';
      }
      if (offer.purpose === 'transfer') this.#completeTransfer(offer, call, at, 'dialog-open');
    } else if (kind === 'hold-confirmed') {
      this.#confirmHold(offer, call, at);
    }
    return { matched: true, offer: this.state.offers[offer.id] };
  }

  /** 供 API / 模拟目的端直接确认移交或候接 */
  confirmOffer(offerId, kind = 'accepted') {
    const offer = this.state.offers[offerId];
    if (!offer) throw new Error('offer 不存在');
    return this.handleOfferReport({ offer: offerId, kind });
  }

  #onOfferAccepted(offer, call, at) {
    offer.status = 'accepted';
    if (offer.purpose === 'hold') {
      this.#confirmHold(offer, call, at);
    } else if (offer.purpose === 'transfer') {
      this.#completeTransfer(offer, call, at, 'accepted');
    } else if (offer.purpose === 'visitor-leg') {
      // 设备接受了接入提示（部分机型以 accepted 表示远端已取得对话）
      call.farDialogConfirmed = true;
      if (call.status !== 'ended' && call.answeredAt) call.status = 'connected';
    }
  }

  handleChunkAck({ terminalId = null, ring = null, offer: offerId, chunk }) {
    const at = this.now();
    const offer = this.state.offers[offerId];
    if (!offer) {
      this.commit('ack-unmatched', { terminalId, ring, offerId, chunk, at }, at);
      return { matched: false };
    }
    const call = this.state.calls[offer.callKey];
    const { firstWitness } = markAck(call.media, offerId, chunk, at);
    this.commit('chunk-ack', { callKey: call.key, offerId, chunk: Number(chunk), firstWitness, at }, at);
    // 门口机确认收到席方下行语音：证明访客端确实听到了对话
    if (offer.purpose === 'visitor-leg' && call.answeredAt && !call.farDialogConfirmed) {
      call.farDialogConfirmed = true;
      call.visitorPromptState = 'dialog-open';
      if (call.status !== 'ended') call.status = 'connected';
    }
    return { matched: true, firstWitness };
  }

  handleDeviceHangup({ terminalId, ring, tick_ms = null }) {
    const device = this.state.devices[terminalId];
    const connId = device?.connIds?.[device.connIds.length - 1] ?? null;
    const boot = connId ? this.state.conns[connId]?.boot : null;
    const call = this.findCallByRing(terminalId, boot, ring)
      ?? Object.values(this.state.calls).find((c) => c.terminalId === terminalId && c.ring === ring && c.status !== 'ended');
    if (!call) return { matched: false };
    return this.endCall(call.key, { by: 'device', reason: 'device-hangup', tickMs: tick_ms });
  }

  // ---------- 人工应答 / 席位 ----------
  answerCall(key, { seatId = this.state.seat.id, agent = 'operator', mode = null } = {}) {
    const at = this.now();
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    if (call.status === 'ended') throw new Error('呼叫已结束');
    const seat = this.state.seats?.[seatId] ?? this.state.seat;
    if (!seat) throw new Error('服务席不存在');
    const existingConv = call.conversationId ? this.state.conversations[call.conversationId] : null;
    if (seat.status === 'occupied' && seat.conversationId && seat.conversationId !== call.conversationId) {
      const occupant = this.state.conversations[seat.conversationId];
      const err = new Error(`席位正被呼叫 ${occupant?.callKey} 占用，不能同时保持两路实时谈话`);
      err.code = 'SEAT_BUSY';
      err.occupantCallKey = occupant?.callKey;
      throw err;
    }
    if (existingConv && ['connecting', 'live', 'held', 'transferring'].includes(existingConv.phase) && call.answeredAt) {
      return { call: this.callView(call, at), conversation: this.convView(existingConv), reused: true };
    }
    const convId = id('conv');
    const conv = {
      id: convId, callKey: key, seatId, agent,
      mode: mode ?? call.originMedia,
      phase: 'connecting',
      startedAt: at, endedAt: null,
      policyVersion: call.policyVersion,
      policy: call.policy,
      responderOfferId: call.deskOfferId,
      transfers: [],
      hold: { state: 'none', requestedAt: null, confirmedAt: null, confirmDeadlineAt: null, resolveDeadlineAt: null },
    };
    this.commit('call-answered', { callKey: key, conversation: conv, seatId, agent, mode: conv.mode, at }, at);
    if (call.deskOfferId) this.commit('offer-answer', { offerId: call.deskOfferId, by: agent, at }, at);

    // 向访客侧发出人工接入提示（只是提示；displayed/dialog-open 另报）
    const visitor = this.state.offers[call.visitorOfferId];
    if (visitor) {
      this.#sendCommand({
        terminalId: call.terminalId, frameType: 3,
        payload: { ring: call.ring, offer: visitor.id, action: 'answer-prompt', conversation: convId, text: '物业服务员已接入，请讲话' },
        callKey: key, offerId: visitor.id,
      });
    }
    // 仅通知偏好：代接后只发一条到场通知，且不投递留言内容
    this.#deliverArrivalNotices(call, at);
    return { call: this.callView(this.getCall(key), at), conversation: this.convView(this.state.conversations[convId]) };
  }

  #deliverArrivalNotices(call, at) {
    if (!call.recipientId || !this.directory?.getPerson(call.recipientId)) return;
    const candidates = this.directory.candidateRoutes(call.recipientId, {
      overrides: this.state.preferences, addedRoutes: this.state.addedRoutes,
    });
    for (const c of candidates.filter((x) => x.purpose === 'in-person-notice')) {
      const noticeId = id('notice');
      const already = call.notices.some((n) => n.routeKey === c.key);
      if (already) continue; // 同一呼叫只通知一次
      const eligible = c.usable && this.#preferenceAllows({
        callKey: call.key, endpoint: c.endpoint, purpose: 'notice',
      });
      const notice = {
        id: noticeId, callKey: call.key, personId: call.recipientId,
        endpoint: c.endpoint, routeKey: c.key,
        text: `住户 ${call.recipientId} 的访客已由物业席代接（呼叫 ${call.ring}，来源 ${call.terminalId}），请知悉到场`,
        status: eligible ? 'created' : 'blocked',
        reason: eligible ? null : c.preferenceReason ?? 'eligibility-ineligible',
        createdAt: at, deliveredAt: null, confirmedAt: null,
      };
      this.commit('notice-created', { notice }, at);
      if (eligible) {
        const cmd = this.#sendCommand({
          terminalId: c.endpoint, frameType: 3,
          payload: { ring: call.ring, action: 'arrival-notice', noticeId, text: notice.text },
          callKey: call.key,
        });
        this.commit('notice-status', { noticeId, status: 'queued', cmdId: cmd.cmdId, at }, at);
      } else {
        this.commit('session-notice', {
          callKey: call.key, code: 'notice-blocked',
          message: `到场通知因联系点资格失效未发送到 ${c.endpoint}`,
          categories: { blocked: 1 }, at,
        }, at);
      }
    }
  }

  // ---------- 候接协调 ----------
  requestHold(key, { reason = '协调另一路呼叫' } = {}) {
    const at = this.now();
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    const conv = this.state.conversations[call.conversationId];
    if (!conv || !['connecting', 'live'].includes(conv.phase)) {
      throw new Error('只有当前占席且尚未结束的通话可以发起候接');
    }
    if (conv.hold.state === 'requested') return { hold: conv.hold, reused: true };
    const policy = conv.policy ?? call.policy;
    const holdOffer = this.#addOffer(call, {
      endpoint: call.terminalId, purpose: 'hold', mediaKind: call.originMedia,
      capability: call.originMedia, eligibility: { eligible: true, reason: '席方候接协调' }, status: 'created',
    }, at);
    conv.hold = {
      state: 'requested', requestedAt: at, confirmedAt: null,
      confirmDeadlineAt: at + policy.holdConfirmMs,
      resolveDeadlineAt: at + policy.holdResolveMs,
      offerId: holdOffer.id, reason,
    };
    this.commit('hold-requested', {
      callKey: key, conversationId: conv.id, offerId: holdOffer.id,
      confirmDeadlineAt: conv.hold.confirmDeadlineAt, resolveDeadlineAt: conv.hold.resolveDeadlineAt,
      reason, at,
    }, at);
    // 候接提示发出；在终端 accepted（可确认候接）之前席位不释放
    this.#sendCommand({
      terminalId: call.terminalId, frameType: 3,
      payload: { ring: call.ring, offer: holdOffer.id, action: 'hold', text: '请稍候，物业正在协调另一路呼叫', deadline_ms: policy.holdConfirmMs },
      callKey: key, offerId: holdOffer.id,
    });
    return { hold: conv.hold };
  }

  #confirmHold(offer, call, at) {
    const conv = this.state.conversations[call.conversationId];
    if (!conv || conv.hold?.state !== 'requested') return;
    conv.hold.state = 'confirmed';
    conv.hold.confirmedAt = at;
    conv.phase = 'held';
    call.status = 'held';
    this.commit('hold-confirmed', { callKey: call.key, offerId: offer.id, at }, at);
    // 终端可确认的候接成立 -> 交回席位（仅此路径释放）
    this.commit('seat-released', { seatId: this.state.seat.id, conversationId: conv.id, reason: 'hold-confirmed' }, at);
    this.state.seat.status = 'free';
    this.state.seat.conversationId = null;
    addNotice(call.media, at, 'hold-confirmed', '候接已获终端确认，席位已交回；须在时限内接通或改路', { waiting: 0, missing: 0, confirmed: 1 });
    this.commit('session-notice', { callKey: call.key, code: 'hold-confirmed', message: '候接已确认，席位交回', categories: { confirmed: 1 }, at }, at);
  }

  resumeHold(key) {
    const at = this.now();
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    const conv = this.state.conversations[call.conversationId];
    if (!conv || conv.phase !== 'held') throw new Error('该呼叫不在候接状态');
    if (this.state.seat.status === 'occupied' && this.state.seat.conversationId !== conv.id) {
      const occupant = this.state.conversations[this.state.seat.conversationId];
      const err = new Error(`席位正被 ${occupant?.callKey} 占用，无法恢复本路`);
      err.code = 'SEAT_BUSY';
      throw err;
    }
    this.commit('hold-resumed', { callKey: key, conversationId: conv.id, at }, at);
    conv.phase = 'connecting';
    conv.hold.state = 'none';
    conv.hold.requestedAt = null;
    call.status = 'answered';
    this.state.seat.status = 'occupied';
    this.state.seat.conversationId = conv.id;
    const holdOffer = conv.hold.offerId ? this.state.offers[conv.hold.offerId] : null;
    this.#sendCommand({
      terminalId: call.terminalId, frameType: 3,
      payload: { ring: call.ring, offer: call.visitorOfferId, action: 'resume', text: '物业服务员恢复通话' },
      callKey: key, offerId: call.visitorOfferId,
    });
    return this.callView(call, at);
  }

  /** 显式改走某条路径（API / 到期自动） */
  rerouteCall(key, targetEndpoint = null, { reason = 'operator-reroute', at = this.now() } = {}) {
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    const target = targetEndpoint ?? this.#bestAlternative(call);
    if (!target) throw new Error('没有可用的替代路径');
    return this.#openTransfer(call, target, reason, at);
  }

  #bestAlternative(call) {
    const candidates = this.directory?.candidateRoutes(call.recipientId, {
      overrides: this.state.preferences, addedRoutes: this.state.addedRoutes,
    }) ?? [];
    const usable = candidates.filter((c) => c.usable && c.endpoint !== call.terminalId && c.purpose !== 'in-person-notice');
    return usable[0]?.endpoint ?? null;
  }

  // ---------- 跨区移交 ----------
  transferCall(key, targetEndpoint, { reason = 'operator-transfer' } = {}) {
    const at = this.now();
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    if (call.status === 'ended') throw new Error('呼叫已结束');
    const target = this.directory?.getTerminal(targetEndpoint);
    if (!target) throw new Error(`目标终端 ${targetEndpoint} 不在名册`);
    return this.#openTransfer(call, targetEndpoint, reason, at);
  }

  #openTransfer(call, targetEndpoint, reason, at) {
    const conv = this.state.conversations[call.conversationId];
    const targetDef = this.directory?.getTerminal(targetEndpoint);
    const requiredMode = call.originMedia === 'caption' ? 'caption' : 'audio';
    const targetModes = targetDef?.modes ?? [];
    const adapted = requiredMode === 'audio' && !targetModes.includes('audio') && targetModes.includes('caption');
    const offer = this.#addOffer(call, {
      endpoint: targetEndpoint, purpose: 'transfer',
      mediaKind: adapted ? 'caption' : requiredMode,
      capability: adapted ? 'caption' : requiredMode,
      adapted,
      eligibility: { eligible: true, reason }, status: 'created',
    }, at);
    this.commit('transfer-requested', {
      callKey: call.key, conversationId: call.conversationId, offerId: offer.id,
      fromOfferId: conv?.responderOfferId ?? call.deskOfferId,
      targetEndpoint, reason, adapted, at,
      linkReady: this.#linkReadyFor(call, targetEndpoint),
    }, at);
    this.#dispatchOffer(call, offer, at, 'transfer-offer', {
      text: `请 ${targetEndpoint} 接续呼叫 ${call.ring}（${adapted ? '音频→字幕适配' : requiredMode}）`,
    });
    return { offer: this.state.offers[offer.id], adapted };
  }

  #completeTransfer(offer, call, at, via) {
    if (offer.status === 'transfer-done') return;
    const conv = this.state.conversations[call.conversationId];
    const fromOfferId = conv?.responderOfferId ?? call.deskOfferId;
    const targetBuffer = offer.bufferChunks ?? this.state.devices[offer.endpoint]?.bufferChunks ?? null;
    // 纯计划：旧腿已确认片段继承不重发，未确认小段按新终端缓冲裁剪
    const plan = planHandoff(call.media, fromOfferId, offer.id, targetBuffer);
    // 先提交确认事件：归约器统一落台账、切换回应腿（重放一致）
    this.commit('transfer-confirmed', {
      callKey: call.key, conversationId: call.conversationId, offerId: offer.id,
      fromOfferId, targetEndpoint: offer.endpoint, via, targetBuffer, catchUp: plan, at,
    }, at);
    // 再把追赶段真正发出（命令的 command-sent 驱动 sent 状态）
    for (const chunk of plan.send) {
      const src = call.media.chunks[chunk] ?? call.media.outboundChunks?.[chunk];
      this.#sendRelayChunk(call, offer, chunk, src, at);
    }
    for (const chunk of plan.missing) {
      this.commit('chunk-delivery', { callKey: call.key, offerId: offer.id, chunk, status: 'missing', reason: 'handoff-buffer-overflow', at }, at);
    }
    if (plan.missing.length) {
      this.commit('session-notice', {
        callKey: call.key, code: 'handoff-gap',
        message: `移交 ${offer.endpoint} 时 ${plan.missing.length} 个片段超出其缓冲上限无法续上：${plan.missing.join(',')}`,
        categories: { missing: plan.missing.length, waiting: plan.send.length, confirmed: plan.inheritedConfirmed.length },
        chunks: plan.missing, at,
      }, at);
    }
    // 目的端已确认 -> 原回应腿（通常是服务席）交回席位；同一呼叫只保留一个对话
    const seat = this.state.seat;
    if (seat.conversationId === call.conversationId) {
      this.commit('seat-released', { seatId: seat.id, conversationId: call.conversationId, reason: 'transfer-confirmed' }, at);
    }
    // 向旧地点/旧腿发送结案通知（幂等；未送达恢复后可查实，绝不因此开第二通）
    this.#sendCloseNotice(call, fromOfferId, at, 'transfer-complete');
  }

  #sendCloseNotice(call, offerId, at, reason) {
    const offer = offerId ? this.state.offers[offerId] : null;
    const endpoint = offer?.endpoint ?? this.state.seat.terminalId;
    if (call.closeNotices[endpoint]) return call.closeNotices[endpoint];
    const cmd = this.#sendCommand({
      terminalId: endpoint, frameType: 3,
      payload: { ring: call.ring, action: 'call-close-notice', reason, callKey: call.key },
      callKey: call.key, offerId: offerId ?? null,
    });
    const rec = { endpoint, cmdId: cmd.cmdId, status: 'queued', at };
    call.closeNotices[endpoint] = rec;
    this.commit('close-notice', { callKey: call.key, ...rec }, at);
    return rec;
  }

  // ---------- 媒体：席方下行 / 字幕修订 ----------
  injectSeatMedia(key, { chunk, pcm_base64 = null, duration_ms = 1, pcmBytes = null } = {}) {
    const at = this.now();
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    const conv = this.state.conversations[call.conversationId];
    const id = Number(chunk ?? Object.keys(call.media.outboundChunks ?? {}).length + 1);
    if (!call.media.outboundChunks) call.media.outboundChunks = {};
    const bytes = pcmBytes ?? (pcm_base64 ? Buffer.from(pcm_base64, 'base64').length : 16 * duration_ms);
    call.media.outboundChunks[id] = { chunk: id, pcm_base64, duration_ms, pcmBytes: bytes, at };
    this.commit('outbound-chunk-in', { callKey: key, chunk: id, durationMs: duration_ms, pcmBytes: bytes, at }, at);
    const visitor = this.state.offers[call.visitorOfferId];
    if (visitor) {
      this.commit('chunk-delivery', { callKey: key, offerId: visitor.id, chunk: id, status: 'waiting', direction: 'outbound', at }, at);
      this.#sendCommand({
        terminalId: call.terminalId, frameType: 2,
        payload: { ring: call.ring, offer: visitor.id, chunk: id, duration_ms: duration_ms, pcm_base64 },
        callKey: key, offerId: visitor.id,
        ref: { direction: 'outbound', media: { offerId: visitor.id, chunk: id } },
      });
    }
    return { chunk: id };
  }

  /** 旧门口机 type18 连续语音片段 */
  handleLegacyAudio(frame, { connId = null } = {}) {
    const at = this.now();
    const conn = connId ? this.state.conns[connId] : null;
    const terminalId = frame.terminal ?? conn?.terminalId ?? null;
    if (!terminalId) throw new Error('语音片段缺少来源终端（连接未登录）');
    const boot = frame.boot ?? conn?.boot ?? null;
    const call = this.findCallByRing(terminalId, boot, frame.ring)
      ?? Object.values(this.state.calls).find((c) => c.terminalId === terminalId && c.ring === frame.ring && c.status !== 'ended');
    if (!call || call.status === 'ended') {
      this.commit('media-rejected', { callKey: call?.key ?? callKey(terminalId, boot, frame.ring), chunk: frame.chunk, reason: !call ? 'unknown-call' : 'call-ended', at }, at);
      return { accepted: false };
    }
    const pcmBytes = frame.pcm_base64 ? Buffer.from(frame.pcm_base64, 'base64').length : 0;
    ingestSourceChunk(call.media, {
      chunk: frame.chunk, kind: 'audio', durationMs: frame.duration_ms ?? null, pcmBytes,
      pcm_base64: frame.pcm_base64 ?? null,
    }, at);
    this.commit('media-chunk-in', {
      callKey: call.key, chunk: Number(frame.chunk), kind: 'audio',
      durationMs: frame.duration_ms ?? null, pcmBytes, at,
    }, at);
    this.#fanoutInbound(call, Number(frame.chunk), 'audio', at);
    return { accepted: true, callKey: call.key, chunk: frame.chunk };
  }

  #handleCaption(event, at) {
    const key = callKey(event.device, event.boot ?? null, event.ring);
    const call = this.state.calls[key] ?? this.state.calls[callKey(event.device, 'unknown', event.ring)];
    if (!call || call.status === 'ended') {
      this.commit('caption-revision-rejected', {
        callKey: key, chunk: event.chunk, revision: event.revision,
        reason: !call ? 'unknown-call' : 'call-ended', at,
      }, at);
      return { accepted: false, reason: !call ? 'unknown-call' : 'call-ended' };
    }
    const { created, revised } = ingestSourceChunk(call.media, {
      chunk: event.chunk, kind: 'caption', revision: event.revision, text: event.caption,
    }, at);
    this.commit('media-chunk-in', {
      callKey: call.key, chunk: Number(event.chunk), kind: 'caption',
      revision: event.revision ?? 1, text: event.caption ?? null, created, revised, at,
    }, at);
    // 迟到修订只改本呼叫本 chunk；按当前资格扇出，失格端点不再收到
    this.#fanoutInbound(call, Number(event.chunk), 'caption', at, {
      revision: event.revision ?? 1, text: event.caption ?? null,
    });
    return { accepted: true, callKey: call.key, chunk: event.chunk, revised };
  }

  /**
   * 把一条源片段扇出到所有应接收的腿。
   * 来源腿（访客设备本身）绝不回投；服务席走 SSE/API（事件即投递）；
   * 设备腿发 device-command，由 command-sent/returned 驱动 sent 状态。
   */
  #fanoutInbound(call, chunk, kind, at, caption = null) {
    for (const oid of call.offers) {
      const offer = this.state.offers[oid];
      if (!offer || oid === call.visitorOfferId) continue;
      // 来源设备本身就是访客侧腿：同一终端上的重复路由不回投其上行内容（防回声）
      if (offer.endpoint === call.terminalId) continue;
      if (!this.#offerReceives(offer, kind)) continue;
      if (offer.status === 'revoked' || offer.status === 'cancelled') {
        markBlocked(call.media, offer.id, chunk, at, 'endpoint-revoked');
        this.commit('chunk-delivery', { callKey: call.key, offerId: offer.id, chunk, status: 'blocked', at }, at);
        continue;
      }
      if (!this.#preferenceAllows(offer)) {
        this.#revokeOffer(offer.id, 'preference-changed', at);
        continue;
      }
      if (!this.#preferenceAllows(offer)) {
        this.#revokeOffer(offer.id, 'preference-changed', at);
        continue;
      }
      this.commit('chunk-delivery', { callKey: call.key, offerId: offer.id, chunk, status: 'waiting', at }, at);
      if (offer.purpose === 'desk-answer') {
        this.commit('chunk-delivery', { callKey: call.key, offerId: offer.id, chunk, status: 'sent', via: 'sse', at }, at);
        continue;
      }
      if (kind === 'caption') {
        const src = call.media.chunks[chunk];
        const cur = caption ?? src?.current ?? { revision: 1, text: '' };
        this.#sendCaptionUpdate(call, offer, chunk, cur.revision ?? 1, cur.text ?? '', at);
      } else {
        const src = call.media.chunks[chunk];
        this.#sendRelayChunk(call, offer, chunk, src, at);
      }
    }
  }

  #offerReceives(offer, kind) {
    if (offer.purpose === 'desk-answer') return true; // 席席通过 SSE/API 取全部内容
    if (offer.purpose === 'resident-caption' || offer.mediaKind === 'caption') return kind === 'caption';
    if (offer.purpose === 'resident-audio' || offer.mediaKind === 'audio') return kind === 'audio';
    if (offer.purpose === 'transfer') return offer.mediaKind === kind || offer.adapted;
    if (offer.purpose === 'hold') return false;
    if (offer.purpose === 'notice') return false;
    return false;
  }

  #sendCaptionUpdate(call, offer, chunk, revision, text, at) {
    this.#sendCommand({
      terminalId: offer.endpoint, frameType: 3,
      payload: { ring: call.ring, offer: offer.id, action: 'caption-update', chunk, revision, caption: text },
      callKey: call.key, offerId: offer.id, ref: { media: { offerId: offer.id, chunk } },
    });
  }

  #sendRelayChunk(call, offer, chunk, src, at) {
    if (src?.kind === 'caption') {
      const cur = src.current ?? { revision: 1, text: '' };
      this.#sendCaptionUpdate(call, offer, chunk, cur.revision, cur.text, at);
      return;
    }
    this.#sendCommand({
      terminalId: offer.endpoint, frameType: 2,
      payload: { ring: call.ring, offer: offer.id, chunk, duration_ms: src?.durationMs ?? 1, pcm_base64: src?.pcm_base64 ?? null },
      callKey: call.key, offerId: offer.id, ref: { media: { offerId: offer.id, chunk } },
    });
  }

  // ---------- 偏好 / 名册变更 ----------
  setPreference({ personId, endpoint, purpose, eligible, reason = null, by = 'operator' }) {
    const at = this.now();
    const key = routeKey({ endpoint, purpose });
    this.commit('preference-changed', { personId, routeKey: key, endpoint, purpose, eligible, reason, by, at }, at);
    // 立即影响在途呼叫：已交提示保留历史，后续不得再从失格端点领取
    for (const call of Object.values(this.state.calls)) {
      if (call.recipientId !== personId || call.status === 'ended') continue;
      for (const oid of call.offers) {
        const offer = this.state.offers[oid];
        const op = offer.purpose.startsWith('resident-') ? offer.purpose.slice(9) : offer.purpose;
        if (offer.endpoint === endpoint && op === purpose && eligible === false) {
          this.#revokeOffer(offer.id, reason ?? 'preference-revoked', at);
        }
      }
    }
    return this.state.preferences[personId]?.[key] ?? null;
  }

  addContactRoute({ personId, route, reason = 'contact-point-change', by = 'operator' }) {
    const at = this.now();
    this.commit('route-added', { personId, route, reason, by, at }, at);
    // 为该住户所有在途呼叫补开新联系点的腿，并把未确认小段追过去
    for (const call of Object.values(this.state.calls)) {
      if (call.recipientId !== personId || call.status === 'ended') continue;
      const exists = call.offers.some((oid) => {
        const o = this.state.offers[oid];
        return o.endpoint === route.endpoint && o.purpose === `resident-${route.purpose}`;
      });
      if (exists) continue;
      const offer = this.#addOffer(call, {
        endpoint: route.endpoint, purpose: `resident-${route.purpose}`, mediaKind: route.purpose,
        capability: route.purpose, eligibility: { eligible: true, reason }, status: 'created',
      }, at);
      this.#dispatchOffer(call, offer, at, 'route-offer', { text: `联系点变更后改由 ${route.endpoint} 接续` });
    }
    return route;
  }

  changeContact({ personId, fromEndpoint, fromPurpose, toRoute, reason = '住户联系点变更' }) {
    this.setPreference({ personId, endpoint: fromEndpoint, purpose: fromPurpose, eligible: false, reason });
    this.addContactRoute({ personId, route: toRoute, reason });
  }

  #revokeOffer(offerId, reason, at = this.now()) {
    const offer = this.state.offers[offerId];
    if (!offer || ['revoked', 'cancelled'].includes(offer.status)) return;
    const call = this.state.calls[offer.callKey];
    // 归约器负责把变更时在途片段标注为 blocked（已确认历史保留）
    this.commit('offer-revoked', { offerId, callKey: offer.callKey, reason, at }, at);
    const blockedCount = Object.values(call?.media.legs[offerId]?.deliveries ?? {})
      .filter((d) => d.status === 'blocked').length;
    this.commit('session-notice', {
      callKey: offer.callKey, code: 'route-revoked',
      message: `路线 ${offer.endpoint} 已失去收件资格：此前实际交付保留，变更期间未送达 ${blockedCount} 段已标注`,
      categories: { blocked: blockedCount }, at,
    }, at);
  }

  // ---------- 班次 / 策略 / 链路 ----------
  setPolicy(patch = {}, { effective = 'now', by = 'operator' } = {}) {
    const at = this.now();
    if (effective === 'next-shift') {
      const next = policyWith({ ...this.state.policy, ...patch, version: this.state.policy.version + 1 }, { ...DEFAULT_POLICY, ...this.state.policy });
      this.commit('policy-pending', { policy: next, by, at }, at);
      return { pending: next };
    }
    const next = policyWith({ ...this.state.policy, ...patch, version: this.state.policy.version + 1 });
    this.commit('policy-changed', { policy: next, by, at }, at);
    return { policy: this.state.policy };
  }

  advanceShift({ by = 'operator' } = {}) {
    const at = this.now();
    const shift = this.state.shift + 1;
    if (this.state.pendingPolicy) {
      const policy = { ...this.state.pendingPolicy, shift };
      this.commit('policy-changed', { policy, by, at, shift }, at);
      this.commit('shift-advanced', { shift, by, at }, at);
    } else {
      this.commit('shift-advanced', { shift, by, at }, at);
    }
    return { shift, policy: this.state.policy };
  }

  pauseLink(name, by = 'operator') {
    if (!(name in this.state.links) && !this.directory?.linkNames?.().includes(name)) {
      throw new Error(`未知链路 ${name}`);
    }
    this.commit('link-paused', { name, by, at: this.now() });
  }

  resumeLink(name, by = 'operator') {
    this.commit('link-resumed', { name, by, at: this.now() });
    // 恢复后补发所有 awaiting-link 的 offer
    const at = this.now();
    for (const offer of Object.values(this.state.offers)) {
      if (offer.status !== 'awaiting-link') continue;
      const call = this.state.calls[offer.callKey];
      this.#dispatchOffer(call, offer, at, offer.purpose === 'transfer' ? 'transfer-offer' : 'route-offer');
    }
  }

  // ---------- 挂机 / 结案 ----------
  endCall(key, { by = 'seat', reason = 'operator-hangup', tickMs = null } = {}) {
    const at = this.now();
    const call = this.getCall(key);
    if (!call) throw new Error('呼叫不存在');
    if (call.status === 'ended') return { call: this.callView(call, at), ended: true };
    this.commit('call-hungup', { callKey: key, by, reason, tickMs, at }, at);
    const conv = call.conversationId ? this.state.conversations[call.conversationId] : null;
    if (conv) {
      conv.phase = 'ended';
      conv.endedAt = at;
    }
    if (this.state.seat.conversationId === call.conversationId) {
      this.state.seat.status = 'free';
      this.state.seat.conversationId = null;
      this.commit('seat-released', { seatId: this.state.seat.id, conversationId: call.conversationId, reason: `call-ended:${reason}` }, at);
    }
    for (const oid of call.offers) {
      const offer = this.state.offers[oid];
      if (offer && !['dialog-open', 'accepted', 'transfer-done', 'revoked', 'cancelled'].includes(offer.status)) {
        this.commit('offer-cancelled', { offerId: oid, callKey: key, reason: `call-ended:${reason}`, at }, at);
        offer.status = 'cancelled';
      }
    }
    this.#sendCloseNotice(call, call.visitorOfferId, at, reason);
    this.commit('call-closed', { callKey: key, reason, summary: this.#summary(call) }, at);
    return { call: this.callView(this.getCall(key), at), ended: false };
  }

  #summary(call) {
    return {
      key: call.key, terminal: call.terminalId, ring: call.ring, recipient: call.recipientId,
      redeliveries: call.redeliveries.length,
      answered: Boolean(call.answeredAt),
      connected: call.farDialogConfirmed,
      offers: call.offers.length,
      media: summarizeMedia(call.media),
      notices: call.notices.length,
    };
  }

  // ---------- 定时 sweep：时限 / 候接解决 ----------
  sweep(now = this.now()) {
    const events = [];
    for (const call of Object.values(this.state.calls)) {
      if (call.status === 'ended') continue;
      // 答复时限
      if (call.answerDeadlineAt && now >= call.answerDeadlineAt && !call.deadlineMissedAt && !call.answeredAt) {
        call.deadlineMissedAt = now;
        this.commit('answer-deadline-missed', { callKey: call.key, at: now });
        addNotice(call.media, now, 'answer-deadline', '答复时限已过，仍可人工补接或改走合格路径', {});
        this.commit('session-notice', { callKey: call.key, code: 'answer-deadline', message: '呼叫答复时限错过', at: now }, now);
      }
      const conv = call.conversationId ? this.state.conversations[call.conversationId] : null;
      if (conv?.hold?.state === 'requested' && now >= conv.hold.confirmDeadlineAt) {
        conv.hold.state = 'confirm-timeout';
        this.commit('hold-confirm-timeout', { callKey: call.key, conversationId: conv.id, at: now });
        this.commit('session-notice', {
          callKey: call.key, code: 'hold-confirm-timeout',
          message: '候接提示未获终端确认（displayed 不算确认），席位继续由本路占用', categories: { waiting: 1 }, at: now,
        }, now);
      }
      if (conv?.hold?.state === 'confirmed' && now >= conv.hold.resolveDeadlineAt) {
        events.push(this.#resolveHoldDeadline(call, conv, now));
      }
    }
    return events;
  }

  #resolveHoldDeadline(call, conv, at) {
    const policy = conv.policy ?? call.policy;
    const seatBusy = this.state.seat.status === 'occupied' && this.state.seat.conversationId !== conv.id;
    const alt = this.#bestAlternative(call);
    // 席位空闲：按承诺明确恢复本路接通
    if (!seatBusy) {
      this.resumeHold(call.key);
      this.commit('hold-resolution', { callKey: call.key, conversationId: conv.id, outcome: 'reconnect-seat', at }, at);
      return { outcome: 'reconnect-seat' };
    }
    // 席位已被第二路占用：在时限内改走该住户当前合格的允许路径
    if (policy.autoReroute !== false && alt) {
      const { offer } = this.#openTransfer(call, alt, 'hold-deadline-reroute', at);
      this.commit('hold-resolution', { callKey: call.key, conversationId: conv.id, outcome: 'reroute', targetOfferId: offer.id, targetEndpoint: alt, at }, at);
      conv.hold.state = 'resolved-reroute';
      call.status = 'answered';
      return { outcome: 'reroute', target: alt };
    }
    // 无替代路径：保持候接并给一个短续期，继续明示
    const nextDeadline = at + policy.holdResolveMs;
    conv.hold.resolveDeadlineAt = nextDeadline;
    this.commit('hold-resolution', {
      callKey: call.key, conversationId: conv.id, outcome: 'waiting-seat',
      at, renewed: true, resolveDeadlineAt: nextDeadline,
    }, at);
    return { outcome: 'waiting-seat' };
  }

  // ---------- 重连续传 ----------
  #reconcileTerminal(terminalId, at) {
    const device = this.state.devices[terminalId];
    const buffer = device?.bufferChunks ?? null;
    for (const call of Object.values(this.state.calls)) {
      if (call.status === 'ended') continue;
      for (const oid of call.offers) {
        const offer = this.state.offers[oid];
        if (!offer || offer.endpoint !== terminalId) continue;
        const leg = call.media.legs[oid];
        if (!leg || Object.keys(leg.deliveries).length === 0) continue;
        if (offer.purpose === 'visitor-leg' || offer.purpose === 'transfer' || offer.purpose === 'resident-audio') {
          const plan = reconnectResendPlan(call.media, oid, at);
          offer.bufferChunks = buffer ?? offer.bufferChunks;
          if (plan.missing.length) {
            addNotice(call.media, at, 'reconnect-gap',
              `重连续传：${plan.missing.length} 段超出缓冲上限无法续上（${plan.missing.join(',')}）`,
              { missing: plan.missing.length, waiting: plan.send.length, confirmed: plan.confirmed.length });
            this.commit('session-notice', {
              callKey: call.key, code: 'reconnect-gap', message: '重连后部分片段无法续上',
              categories: { missing: plan.missing.length, waiting: plan.send.length, confirmed: plan.confirmed.length },
              chunks: plan.missing, at,
            }, at);
          }
          for (const chunk of plan.send) {
            const src = call.media.chunks[chunk] ?? call.media.outboundChunks?.[chunk];
            if (!src) continue;
            this.#sendRelayChunk(call, offer, chunk, src, at);
          }
        }
      }
    }
  }
}

export function callKey(terminalId, boot, ring) {
  return `${terminalId}:${boot ?? 'unknown'}:${ring}`;
}

function summarizeMedia(media) {
  const summary = { waiting: 0, sent: 0, confirmed: 0, missing: 0, blocked: 0, sourceChunks: Object.keys(media.chunks ?? {}).length, outboundChunks: Object.keys(media.outboundChunks ?? {}).length, notices: media.notices.length };
  for (const leg of Object.values(media.legs ?? {})) {
    for (const d of Object.values(leg.deliveries)) summary[d.status] = (summary[d.status] ?? 0) + 1;
  }
  return summary;
}

// ================= 状态初始化与归约 =================
function initialState(directory, policyOverride) {
  const policy = policyWith(policyOverride ?? {});
  const linkNames = directory?.linkNames?.() ?? ['resident-original', 'resident-relocation'];
  const links = {};
  for (const name of linkNames) links[name] = true;
  const seatTerminal = directory?.terminals?.has?.('partner-seat') ? 'partner-seat' : 'partner-seat';
  return {
    seq: 0,
    shift: 1,
    policy,
    policyVersions: [policy],
    pendingPolicy: null,
    preferences: {},
    addedRoutes: {},
    devices: {},
    conns: {},
    links,
    calls: {},
    offers: {},
    commands: {},
    conversations: {},
    rejected: [],
    seat: { id: 'desk-1', terminalId: seatTerminal, status: 'free', conversationId: null, agent: null },
    stats: { rings: 0, answers: 0 },
  };
}

function reduce(state, event) {
  const { type, data } = event;
  state.seq = event.seq;
  switch (type) {
    case 'service-started':
      state.startedAt = data.at;
      break;
    case 'device-login': {
      state.conns[data.connId] = { id: data.connId, terminalId: data.terminalId, boot: data.boot, connectedAt: data.at, transport: data.transport };
      const d = state.devices[data.terminalId] ?? { id: data.terminalId, location: null, connIds: [] };
      d.id = data.terminalId;
      d.boot = data.boot;
      d.features = data.features;
      d.bufferChunks = data.bufferChunks;
      d.transport = data.transport;
      d.online = true;
      d.lastSeenAt = data.at;
      d.connIds = d.connIds ?? [];
      if (!d.connIds.includes(data.connId)) d.connIds.push(data.connId);
      state.devices[data.terminalId] = d;
      break;
    }
    case 'device-seen': {
      const d = state.devices[data.terminalId] ?? { id: data.terminalId, connIds: [] };
      d.lastSeenAt = data.at;
      d.transport = data.transport;
      d.boot = data.boot ?? d.boot;
      state.devices[data.terminalId] = d;
      break;
    }
    case 'device-disconnected': {
      delete state.conns[data.connId];
      const d = state.devices[data.terminalId];
      if (d) {
        d.connIds = (d.connIds ?? []).filter((c) => c !== data.connId);
        if (data.connId.startsWith('tcp-') || d.connIds.length === 0) d.online = d.connIds.length > 0;
      }
      break;
    }
    case 'ring-received':
      state.calls[data.call.key] = data.call;
      state.stats.rings += 1;
      break;
    case 'ring-redelivered': {
      const call = state.calls[data.callKey];
      if (call) call.redeliveries.push({ connId: data.connId, tickMs: data.tickMs, at: data.at });
      break;
    }
    case 'call-links': {
      const call = state.calls[data.callKey];
      if (call) {
        call.visitorOfferId = data.visitorOfferId;
        call.deskOfferId = data.deskOfferId;
      }
      break;
    }
    case 'offer-created':
      state.offers[data.offer.id] = data.offer;
      {
        const call = state.calls[data.offer.callKey];
        if (call && !call.offers.includes(data.offer.id)) call.offers.push(data.offer.id);
      }
      break;
    case 'offer-dispatched': {
      const o = state.offers[data.offerId];
      if (o && o.status !== 'revoked' && o.status !== 'cancelled') {
        o.status = 'dispatched';
        o.updatedAt = data.at;
      }
      break;
    }
    case 'offer-awaiting-link': {
      const o = state.offers[data.offerId];
      if (o) o.status = 'awaiting-link';
      break;
    }
    case 'offer-report': {
      const o = state.offers[data.offerId];
      if (!o) break;
      o.reports.push({ kind: data.kind, tickMs: data.tickMs, at: data.at });
      o.updatedAt = data.at;
      if (data.kind === 'displayed') o.status = 'displayed';
      else if (data.kind === 'dialog-open') o.status = 'dialog-open';
      else if (data.kind === 'accepted') o.status = 'accepted';
      else if (data.kind === 'hold-confirmed') o.status = 'confirmed';
      const call = state.calls[o.callKey];
      if (call && call.status !== 'ended') {
        if (data.kind === 'dialog-open') {
          call.farDialogConfirmed = true;
          if (o.purpose === 'visitor-leg') call.visitorPromptState = 'dialog-open';
          call.status = 'connected';
          const conv = call.conversationId ? state.conversations[call.conversationId] : null;
          if (conv && conv.phase === 'connecting') conv.phase = 'live';
        } else if (data.kind === 'accepted' && o.purpose === 'visitor-leg' && call.answeredAt) {
          call.farDialogConfirmed = true;
          call.visitorPromptState = 'dialog-open';
          call.status = 'connected';
        } else if (data.kind === 'displayed' && o.purpose === 'visitor-leg') {
          call.visitorPromptState = 'displayed';
        }
      }
      break;
    }
    case 'offer-answer': {
      const o = state.offers[data.offerId];
      if (o) { o.status = 'answered'; o.answeredBy = data.by; o.updatedAt = data.at; }
      break;
    }
    case 'offer-revoked': {
      const o = state.offers[data.offerId];
      if (o) {
        o.status = 'revoked'; o.revokedReason = data.reason; o.updatedAt = data.at;
        const call = state.calls[o.callKey];
        const leg = call?.media.legs[data.offerId];
        if (leg) {
          for (const [chunk, d] of Object.entries(leg.deliveries)) {
            if (d.status === 'waiting') markBlocked(call.media, data.offerId, chunk, data.at, 'revoked-during-change');
            else if (d.status === 'sent') markBlocked(call.media, data.offerId, chunk, data.at, 'undelivered-during-revocation');
          }
        }
      }
      break;
    }
    case 'offer-cancelled': {
      const o = state.offers[data.offerId];
      if (o) { o.status = 'cancelled'; o.cancelReason = data.reason; o.updatedAt = data.at; }
      break;
    }
    case 'route-skipped':
      state.routeSkips ??= [];
      state.routeSkips.push(data);
      break;
    case 'device-command':
      state.commands[data.cmdId] = { id: data.cmdId, ...data };
      break;
    case 'command-sent': {
      const c = state.commands[data.cmdId];
      if (c) {
        c.status = 'sent'; c.sentAt = data.at; c.connId = data.connId;
        const mediaRef = c.ref?.media;
        if (mediaRef) {
          const call = state.calls[c.callKey];
          if (call) markSent(call.media, mediaRef.offerId, mediaRef.chunk, data.at);
        }
      }
      break;
    }
    case 'command-returned': {
      const c = state.commands[data.cmdId];
      if (c) {
        c.status = 'returned'; c.returnedAt = data.at;
        const mediaRef = c.ref?.media;
        if (mediaRef) {
          const call = state.calls[c.callKey];
          if (call) markSent(call.media, mediaRef.offerId, mediaRef.chunk, data.at);
        }
      }
      break;
    }
    case 'call-answered': {
      state.conversations[data.conversation.id] = data.conversation;
      const call = state.calls[data.callKey];
      if (call) {
        call.conversationId = data.conversation.id;
        call.answeredAt = data.at;
        call.status = 'answered';
      }
      state.seat.status = 'occupied';
      state.seat.conversationId = data.conversation.id;
      state.seat.agent = data.agent;
      state.stats.answers += 1;
      break;
    }
    case 'hold-requested': {
      const conv = state.conversations[data.conversationId];
      if (conv) {
        conv.hold = {
          state: 'requested', requestedAt: data.at, confirmedAt: null,
          confirmDeadlineAt: data.confirmDeadlineAt, resolveDeadlineAt: data.resolveDeadlineAt,
          offerId: data.offerId, reason: data.reason,
        };
      }
      const call = state.calls[data.callKey];
      if (call) call.holdState = 'requested';
      break;
    }
    case 'hold-confirmed': {
      const call = state.calls[data.callKey];
      const conv = call ? state.conversations[call.conversationId] : null;
      if (conv?.hold) { conv.hold.state = 'confirmed'; conv.hold.confirmedAt = data.at; conv.phase = 'held'; }
      if (call) { call.status = 'held'; call.holdState = 'confirmed'; }
      break;
    }
    case 'hold-confirm-timeout': {
      const conv = state.conversations[data.conversationId];
      if (conv?.hold) conv.hold.state = 'confirm-timeout';
      break;
    }
    case 'hold-resumed': {
      const conv = state.conversations[data.conversationId];
      if (conv) { conv.phase = 'connecting'; conv.hold.state = 'none'; }
      const call = state.calls[data.callKey];
      if (call) { call.status = 'answered'; call.holdState = 'none'; }
      state.seat.status = 'occupied';
      state.seat.conversationId = data.conversationId;
      break;
    }
    case 'hold-resolution': {
      state.holdResolutions ??= [];
      state.holdResolutions.push(data);
      const call = state.calls[data.callKey];
      const conv = data.conversationId ? state.conversations[data.conversationId] : call?.conversationId ? state.conversations[call.conversationId] : null;
      if (data.outcome === 'reroute' && conv?.hold) {
        conv.hold.state = 'resolved-reroute';
        if (call && call.status !== 'ended') call.status = 'answered';
      }
      if (data.outcome === 'waiting-seat' && conv?.hold && data.resolveDeadlineAt) {
        conv.hold.resolveDeadlineAt = data.resolveDeadlineAt;
      }
      break;
    }
    case 'seat-released':
      if (state.seat.conversationId === data.conversationId) {
        state.seat.status = 'free';
        state.seat.conversationId = null;
      }
      break;
    case 'transfer-requested':
      state.transfers ??= [];
      state.transfers.push(data);
      {
        const call = state.calls[data.callKey];
        const conv = call ? state.conversations[call.conversationId] : state.conversations[data.conversationId];
        if (conv) {
          conv.phase = 'transferring';
          conv.transfers = conv.transfers ?? [];
          conv.transfers.push({
            offerId: data.offerId, fromOfferId: data.fromOfferId,
            targetEndpoint: data.targetEndpoint, at: data.at, reason: data.reason,
          });
        }
      }
      break;
    case 'transfer-confirmed': {
      const offer = state.offers[data.offerId];
      if (offer) offer.status = 'transfer-done';
      const call = state.calls[data.callKey];
      const conv = call ? state.conversations[call.conversationId] : null;
      if (call) {
        // 事件归约时切换回应腿并落追赶台账（与运行期同一纯计划）
        const fromOfferId = data.fromOfferId ?? conv?.responderOfferId ?? call.deskOfferId;
        applyHandoff(call.media, fromOfferId, data.offerId, data.targetBuffer ?? offer?.bufferChunks ?? null, data.at);
        if (conv) {
          conv.responderOfferId = data.offerId;
          conv.phase = data.via === 'dialog-open' || offer?.status === 'dialog-open' ? 'live' : 'connecting';
        }
        if (call.status !== 'ended') call.status = call.farDialogConfirmed ? 'connected' : (call.answeredAt ? 'answered' : call.status);
      }
      break;
    }
    case 'transfer-failed': {
      const offer = state.offers[data.offerId];
      if (offer) offer.status = 'failed';
      const call = state.calls[data.callKey];
      const conv = call ? state.conversations[call.conversationId] : null;
      if (conv) conv.phase = 'live';
      break;
    }
    case 'preference-changed': {
      if (!state.preferences[data.personId]) state.preferences[data.personId] = {};
      state.preferences[data.personId][data.routeKey] = { eligible: data.eligible, reason: data.reason, at: data.at };
      break;
    }
    case 'route-added': {
      if (!state.addedRoutes[data.personId]) state.addedRoutes[data.personId] = [];
      state.addedRoutes[data.personId].push(data.route);
      break;
    }
    case 'policy-changed':
      state.policy = data.policy;
      state.policyVersions.push(data.policy);
      state.pendingPolicy = null;
      if (data.shift) state.shift = data.shift;
      break;
    case 'policy-pending':
      state.pendingPolicy = data.policy;
      break;
    case 'shift-advanced':
      state.shift = data.shift;
      break;
    case 'link-paused':
      state.links[data.name] = false;
      break;
    case 'link-resumed':
      state.links[data.name] = true;
      break;
    case 'media-chunk-in': {
      const call = state.calls[data.callKey];
      if (call) {
        ingestSourceChunk(call.media, {
          chunk: data.chunk, kind: data.kind, revision: data.revision, text: data.text,
          pcmBytes: data.pcmBytes, durationMs: data.durationMs,
        }, event.ts);
      }
      break;
    }
    case 'outbound-chunk-in': {
      const call = state.calls[data.callKey];
      if (call) {
        call.media.outboundChunks ??= {};
        call.media.outboundChunks[data.chunk] = { chunk: data.chunk, durationMs: data.durationMs, pcmBytes: data.pcmBytes, at: data.at };
      }
      break;
    }
    case 'chunk-ack': {
      const call = state.calls[data.callKey];
      if (call) markAck(call.media, data.offerId, data.chunk, data.at);
      break;
    }
    case 'chunk-delivery': {
      const call = state.calls[data.callKey];
      if (!call) break;
      const offer = state.offers[data.offerId];
      enqueueDelivery(call.media, data.offerId, data.chunk, data.at, offer?.bufferChunks ?? null);
      if (data.status === 'sent') markSent(call.media, data.offerId, data.chunk, data.at);
      if (data.status === 'blocked') markBlocked(call.media, data.offerId, data.chunk, data.at, data.reason ?? 'blocked');
      if (data.status === 'missing') markMissing(call.media, data.offerId, data.chunk, data.at, data.reason ?? 'buffer-overflow');
      break;
    }
    case 'media-rejected':
      state.rejected.push(data);
      break;
    case 'notice-created': {
      const call = state.calls[data.notice.callKey];
      if (call) call.notices.push(data.notice);
      break;
    }
    case 'notice-status': {
      const call = Object.values(state.calls).find((c) => c.notices.some((n) => n.id === data.noticeId));
      const notice = call?.notices.find((n) => n.id === data.noticeId);
      if (notice) { notice.status = data.status; if (data.cmdId) notice.cmdId = data.cmdId; }
      break;
    }
    case 'caption-revision-rejected':
      state.rejected.push(data);
      break;
    case 'session-notice': {
      const call = state.calls[data.callKey];
      if (call) call.notices.push({ id: id('n'), ...data });
      break;
    }
    case 'answer-deadline-missed': {
      const call = state.calls[data.callKey];
      if (call && !call.deadlineMissedAt) call.deadlineMissedAt = data.at;
      break;
    }
    case 'call-hungup': {
      const call = state.calls[data.callKey];
      if (call) {
        call.status = 'ended'; call.endedAt = data.at; call.closeReason = data.reason;
        const conv = call.conversationId ? state.conversations[call.conversationId] : null;
        if (conv && conv.phase !== 'ended') { conv.phase = 'ended'; conv.endedAt = data.at; }
      }
      break;
    }
    case 'call-closed': {
      const call = state.calls[data.callKey];
      if (call) call.closedSummary = data.summary;
      break;
    }
    case 'close-notice': {
      const call = state.calls[data.callKey];
      if (call) call.closeNotices[data.endpoint] = { endpoint: data.endpoint, cmdId: data.cmdId, status: data.status, at: data.at };
      break;
    }
    case 'report-unmatched':
    case 'ack-unmatched':
      state.unmatched ??= [];
      state.unmatched.push(data);
      break;
    default:
      // 前向兼容：未知事件保留在日志中即可
      break;
  }
}
