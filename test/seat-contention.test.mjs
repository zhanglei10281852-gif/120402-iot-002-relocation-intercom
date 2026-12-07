import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, basePolicy } from './helpers.mjs';

const T0 = 10_000;

test('席位争用：A 仅显示接入提示未真正接通时，B 不能抢席；A 候接获终端确认后才交席，B 方可应答；A 到期按允许路径改路', () => {
  const h = createHarness({ now: T0, policy: basePolicy({ holdConfirmMs: 100, holdResolveMs: 300, captionAnswerMs: 200 }) });
  h.loginLegacy('old-door-b', 'day-a');

  // A：隔壁旧门口机，访客已看到人工接入提示但尚未听到对话
  const A = h.legacyRing({ ring: 'ring-contend-a', recipient: 'resident-2' });
  const keyA = A.call.key;
  h.engine.answerCall(keyA, { agent: 'waiter-1' });
  const visitorA = h.engine.state.offers[h.engine.getCall(keyA).visitorOfferId];
  h.report(visitorA.id, 'displayed');
  assert.equal(h.engine.callView(h.engine.getCall(keyA)).advisor.connected, false);
  assert.equal(h.engine.state.seat.status, 'occupied');

  // B：便携终端带来有答复时限的字幕呼叫
  h.setClock(T0 + 100);
  const B = h.portable({ kind: 'ring', ring: 'porch-contend-b', recipient: 'resident-7', answer_deadline_ms: 500 });
  const keyB = B.call.key;
  const viewB = h.engine.callView(h.engine.getCall(keyB), h.engine.t);
  assert.ok(viewB.advisor.actions.some((a) => a.key === 'seat-busy' && a.occupantCallKey === keyA));
  assert.ok(viewB.advisor.actions.some((a) => a.key === 'hold-occupant'));

  // 不能靠假设 A 已收到提示来释放席位：B 应答被拒
  assert.throws(() => h.engine.answerCall(keyB), /席位正被呼叫/);
  assert.equal(h.engine.state.seat.conversationId, h.engine.getCall(keyA).conversationId);

  // A 发起需终端确认的候接
  h.setClock(T0 + 200);
  h.engine.requestHold(keyA);
  const convA = h.engine.state.conversations[h.engine.getCall(keyA).conversationId];
  const holdOfferId = convA.hold.offerId;
  assert.equal(h.engine.state.seat.status, 'occupied', '候接请求发出但未确认前席位不释放');

  // 仅 displayed（提示文字显示）不足以确认候接
  h.report(holdOfferId, 'displayed');
  assert.equal(h.engine.state.seat.status, 'occupied');

  // 终端 accepted（可确认候接）-> 交回席位
  h.setClock(T0 + 250);
  h.report(holdOfferId, 'accepted');
  assert.equal(h.engine.state.seat.status, 'free');
  assert.equal(h.engine.getCall(keyA).status, 'held');
  assert.equal(convA.hold.state, 'confirmed');
  assert.equal(convA.hold.resolveDeadlineAt, T0 + 200 + 300);

  // 席位交回后 B 立即可以人工应答
  h.setClock(T0 + 300);
  const ansB = h.engine.answerCall(keyB, { agent: 'waiter-1' });
  assert.equal(h.engine.state.seat.status, 'occupied');
  assert.equal(h.engine.state.seat.conversationId, ansB.conversation.id);
  assert.equal(h.engine.getCall(keyB).status, 'answered');

  // A 想恢复但席位已被 B 占用 -> 不允许抢席
  assert.throws(() => h.engine.resumeHold(keyA), /席位正被/);

  // 越过 A 的候接解决时限：席位被 B 占着，A 自动改走合格的本地值守终端 duty-b
  h.setClock(T0 + 600);
  const resolutions = h.engine.sweep(h.t);
  assert.ok(resolutions.some((r) => r.outcome === 'reroute' && r.target === 'duty-b'), JSON.stringify(resolutions));
  const transferOffer = h.engine.getCall(keyA).offers
    .map((id) => h.engine.state.offers[id]).find((o) => o.purpose === 'transfer' && o.endpoint === 'duty-b');
  assert.ok(transferOffer);
  assert.equal(transferOffer.status, 'dispatched');
  // 席位始终是 B，没有为 A 启动第二场对话
  assert.equal(h.engine.state.seat.conversationId, h.engine.getCall(keyB).conversationId);
  const activeConvs = Object.values(h.engine.state.conversations).filter((c) => c.phase !== 'ended');
  assert.equal(activeConvs.length, 2); // A(held/rerouting) 与 B(live 占席) 各一，但席位只属 B
});

test('字幕答复时限错过后记录逾期，操作者仍可人工补接并看到后续路径', () => {
  const h = createHarness({ now: T0, policy: basePolicy({ captionAnswerMs: 100, allowLateAnswer: true }) });
  const C = h.portable({ kind: 'ring', ring: 'porch-deadline', recipient: 'resident-7', answer_deadline_ms: 100 });
  h.advance(150);
  h.engine.sweep(h.t);
  const call = h.engine.getCall(C.call.key);
  assert.ok(call.deadlineMissedAt);
  assert.ok(h.engine.journal.events.some((e) => e.type === 'answer-deadline-missed'));
  const view = h.engine.callView(call, h.t);
  assert.ok(view.advisor.actions.some((a) => a.key === 'answer-late'));
  // 错过时限后仍能办理
  h.engine.answerCall(C.call.key);
  assert.equal(h.engine.getCall(C.call.key).status, 'answered');
});

test('班次变更只影响新口径；已接通/候接会话按应答当时的策略快照继续；交接争用仍受一席约束', () => {
  const h = createHarness({ now: T0, policy: basePolicy({ holdConfirmMs: 100, holdResolveMs: 1000 }) });
  h.loginLegacy();
  const A = h.legacyRing({ ring: 'ring-shift-a', recipient: 'resident-2' });
  h.engine.answerCall(A.call.key);
  const convAId = h.engine.getCall(A.call.key).conversationId;
  const convA = h.engine.state.conversations[convAId];
  const v1 = h.engine.state.policy.version;

  // 物业复核口径并预约下一班变更（候接解决时限收紧到 50ms）
  h.engine.setPolicy({ holdResolveMs: 50 }, { effective: 'next-shift', by: 'supervisor' });
  assert.equal(h.engine.state.pendingPolicy.holdResolveMs, 50);
  h.engine.advanceShift({ by: 'night-shift' });
  assert.equal(h.engine.state.shift, 2);
  assert.equal(h.engine.state.policy.holdResolveMs, 50);
  assert.equal(h.engine.state.policy.version, v1 + 1); // 下一班策略版本已递增
  // 已接通会话保留当时口径
  assert.equal(convA.policy.holdResolveMs, 1000);
  assert.equal(convA.policyVersion, v1);

  // 班次交接期间 B 到达并试图抢席，仍被拒
  const B = h.portable({ kind: 'ring', ring: 'porch-shift-b', recipient: 'resident-7' });
  assert.throws(() => h.engine.answerCall(B.call.key), /席位正被呼叫/);

  // A 在新班次发起候接，时限按旧快照 1000ms 计算
  h.setClock(T0 + 200);
  h.engine.requestHold(A.call.key);
  const hold = convA.hold;
  assert.equal(hold.resolveDeadlineAt, T0 + 200 + 1000);
  // 终端确认候接
  h.report(hold.offerId, 'accepted');
  assert.equal(h.engine.state.seat.status, 'free');
  // 远未到旧口径解决时限：sweep 不触发改路/重连
  h.setClock(T0 + 500);
  h.engine.sweep(h.t);
  assert.equal(convA.hold.state, 'confirmed');
  // 到旧口径时限后才解决（此时 B 未应答，席位空闲 -> 自动恢复席方接通）
  h.setClock(T0 + 1300);
  const res = h.engine.sweep(h.t);
  assert.ok(res.some((r) => r.outcome === 'reconnect-seat'));
  assert.equal(h.engine.state.seat.status, 'occupied');
  assert.equal(h.engine.state.seat.conversationId, convAId);
});

test('一位服务员同一时刻只能保持一路实时谈话（无候接确认时二次应答被拒）', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy();
  const A = h.legacyRing({ ring: 'ring-one', recipient: 'resident-2' });
  h.engine.answerCall(A.call.key);
  const B = h.portable({ kind: 'ring', ring: 'porch-two', recipient: 'resident-7' });
  assert.throws(
    () => h.engine.answerCall(B.call.key),
    (err) => err.code === 'SEAT_BUSY' && err.occupantCallKey === A.call.key,
  );
  // 状态快照清楚显示哪路占席、哪个提示等待确认
  const snap = h.engine.snapshot();
  assert.equal(snap.seat.status, 'occupied');
  assert.equal(snap.seat.conversation.callKey, A.call.key);
  const aView = snap.calls.find((c) => c.key === A.call.key);
  assert.ok(aView.advisor.actions.some((a) => a.key === 'hold'));
});
