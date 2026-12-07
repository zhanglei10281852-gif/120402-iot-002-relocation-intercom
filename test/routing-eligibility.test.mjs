import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, basePolicy, LAB_DIRECTORY } from './helpers.mjs';

function offersOf(h, key) {
  const call = h.engine.getCall(key);
  return call.offers.map((id) => h.engine.state.offers[id]);
}

/** resident-7 的字幕联系点是独立终端 caption-7（与来件设备 portable-01 不同） */
function captionDirectory() {
  const d = structuredClone(LAB_DIRECTORY);
  d.terminals.push({ id: 'caption-7', location: 'swing-block', modes: ['caption'], can_confirm_dialog: true, buffer_chunks: 2 });
  d.people.find((p) => p.id === 'resident-7').routes = [{ endpoint: 'caption-7', purpose: 'caption' }];
  return d;
}

test('字幕偏好住户只获得字幕路径，不存在音频住户路由', () => {
  const h = createHarness({ policy: basePolicy() });
  const { call } = h.portable({ kind: 'ring', ring: 'porch-5', recipient: 'resident-7', tick_ms: 420 });
  const purposes = offersOf(h, call.key).map((o) => `${o.purpose}@${o.endpoint}`);
  assert.ok(purposes.some((p) => p.startsWith('visitor-leg@portable-01')));
  assert.ok(purposes.some((p) => p.startsWith('desk-answer@partner-seat')));
  assert.ok(purposes.some((p) => p === 'resident-caption@portable-01'));
  assert.equal(purposes.some((p) => p === 'resident-audio@portable-01'), false);
});

test('仅通知偏好：物业代接后只产生一条到场通知，不向通知路由投递留言片段', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy();
  const { call } = h.legacyRing({ ring: 'ring-notify', recipient: 'resident-notify' });
  h.engine.answerCall(call.key);
  const fresh = h.engine.getCall(call.key);
  assert.equal(fresh.notices.filter((n) => n.routeKey?.includes('in-person-notice')).length, 1);
  const notice = fresh.notices.find((n) => n.purpose === undefined && n.text?.includes('到场'));
  assert.ok(notice);
  assert.equal(notice.endpoint, 'partner-seat');
  // 通知命令是 arrival-notice，不是媒体帧
  const noticeCmd = h.commands.find((c) => c.payload.action === 'arrival-notice');
  assert.ok(noticeCmd);
  assert.equal(noticeCmd.frameType, 3);
  // partner-seat 上没有任何 type2 媒体命令来自该 notice 路由
  const mediaToSeat = h.commandsTo('partner-seat').filter((c) => c.frameType === 2);
  assert.equal(mediaToSeat.length, 0);
});

test('资格失效后旧提示的历史交付保留，新片段不再从失格端点领取，变更期未送达被标注', () => {
  const h = createHarness({ policy: basePolicy(), directoryData: captionDirectory() });
  const { call } = h.portable({ kind: 'ring', ring: 'porch-5', recipient: 'resident-7' });
  const rcOffer = offersOf(h, call.key).find((o) => o.purpose === 'resident-caption' && o.endpoint === 'caption-7');
  assert.ok(rcOffer);

  // 同 chunk 两个修订；终端确认 chunk1 已收到
  h.portable({ kind: 'caption', ring: 'porch-5', chunk: 1, revision: 1, caption: '请到旧楼东门' });
  h.portable({ kind: 'caption', ring: 'porch-5', chunk: 1, revision: 2, caption: '请到周转房东门' });
  h.ack(rcOffer.id, 1);
  const legBefore = h.engine.getCall(call.key).media.legs[rcOffer.id];
  assert.equal(legBefore.deliveries[1].status, 'confirmed');
  assert.ok(h.commandsTo('caption-7').some((c) => c.payload.action === 'caption-update'));

  // 联系点变更：caption-7 的字幕资格撤销
  h.engine.setPreference({
    personId: 'resident-7', endpoint: 'caption-7', purpose: 'caption',
    eligible: false, reason: '住户已改到周转房新终端',
  });
  const revoked = h.engine.state.offers[rcOffer.id];
  assert.equal(revoked.status, 'revoked');
  // 前一次实际交付（已确认）必须保留
  const legAfter = h.engine.getCall(call.key).media.legs[rcOffer.id];
  assert.equal(legAfter.deliveries[1].status, 'confirmed');

  // 变更后来了 chunk2：不再向该 offer 发字幕更新
  const commandsForChunk2Before = h.byOffer(rcOffer.id).filter((c) => c.payload.chunk === 2).length;
  h.portable({ kind: 'caption', ring: 'porch-5', chunk: 2, revision: 1, caption: '新地点指引' });
  const commandsForChunk2After = h.byOffer(rcOffer.id).filter((c) => c.payload.chunk === 2).length;
  assert.equal(commandsForChunk2After, commandsForChunk2Before);
  assert.ok(Object.values(h.engine.getCall(call.key).media.legs[rcOffer.id].deliveries).some((d) => d.status === 'blocked'));
  assert.ok(h.engine.getCall(call.key).notices.some((n) => n.code === 'route-revoked'));

  // 服务席与来源腿仍可继续，呼叫没有被整体关闭
  assert.notEqual(h.engine.getCall(call.key).status, 'ended');
});

test('联系点变更后新端点承接后续字幕，旧端点不收到新内容', () => {
  const h = createHarness({ policy: basePolicy(), directoryData: captionDirectory() });
  const { call } = h.portable({ kind: 'ring', ring: 'porch-6', recipient: 'resident-7' });
  h.engine.changeContact({
    personId: 'resident-7',
    fromEndpoint: 'caption-7', fromPurpose: 'caption',
    toRoute: { endpoint: 'duty-s', purpose: 'caption' },
    reason: '搬迁到周转房值守点',
  });
  const newOffer = offersOf(h, call.key).find((o) => o.purpose === 'resident-caption' && o.endpoint === 'duty-s');
  assert.ok(newOffer);
  assert.equal(newOffer.status, 'dispatched');
  assert.ok(h.commandsTo('duty-s').some((c) => c.payload.action === 'route-offer'));

  h.portable({ kind: 'caption', ring: 'porch-6', chunk: 1, revision: 1, caption: '请到 duty-s 接续' });
  assert.ok(h.byOffer(newOffer.id).some((c) => c.payload.action === 'caption-update' && c.payload.caption === '请到 duty-s 接续'));
  // 旧端点不再收到新片段
  const oldOffer = offersOf(h, call.key).find((o) => o.endpoint === 'caption-7');
  assert.ok(!h.byOffer(oldOffer.id).some((c) => c.payload.action === 'caption-update' && c.payload.chunk === 1 && c.payload.revision === 1 && c.payload.caption === '请到 duty-s 接续'));
});

test('迟到修订在呼叫结束后被拒绝，不会改写本呼叫终态或串到下一通呼叫', () => {
  const h = createHarness({ policy: basePolicy() });
  const first = h.portable({ kind: 'ring', ring: 'porch-late', recipient: 'resident-7' });
  h.portable({ kind: 'caption', ring: 'porch-late', chunk: 1, revision: 1, caption: '原版' });
  h.portable({ kind: 'caption', ring: 'porch-late', chunk: 1, revision: 2, caption: '修订版' });
  h.engine.endCall(first.call.key, { by: 'seat' });
  const late = h.portable({ kind: 'caption', ring: 'porch-late', chunk: 1, revision: 9, caption: '迟到的修订' });
  assert.equal(late.accepted, false);
  const call1 = h.engine.getCall(first.call.key);
  assert.equal(call1.media.chunks[1].current.text, '修订版');
  assert.ok(h.engine.state.rejected.some((r) => r.reason === 'call-ended' && r.revision === 9));

  // 下一通呼叫使用新 ring，chunk1 从空开始
  const next = h.portable({ kind: 'ring', ring: 'porch-next', recipient: 'resident-7' });
  h.portable({ kind: 'caption', ring: 'porch-next', chunk: 1, revision: 1, caption: '下一通内容' });
  const call2 = h.engine.getCall(next.call.key);
  assert.equal(call2.media.chunks[1].current.text, '下一通内容');
  assert.notEqual(call2.key, call1.key);
});

test('未知住户来件仍建单并可人工应答；能力不匹配的路由被跳过并留因', () => {
  const custom = structuredClone(LAB_DIRECTORY);
  custom.people.push({ id: 'resident-cap', routes: [{ endpoint: 'portable-01', purpose: 'audio' }] });
  const h = createHarness({ policy: basePolicy(), directoryData: custom });
  h.loginLegacy();
  const unknown = h.legacyRing({ ring: 'ring-stranger', recipient: 'resident-not-in-roster' });
  assert.equal(unknown.call.recipientKnown, false);
  assert.doesNotThrow(() => h.engine.answerCall(unknown.call.key));

  const cap = h.legacyRing({ ring: 'ring-cap', recipient: 'resident-cap' });
  const skip = h.engine.state.routeSkips.find((s) => s.callKey === cap.call.key && s.endpoint === 'portable-01');
  assert.ok(skip);
  assert.equal(skip.reason, 'capability-missing');
  assert.equal(offersOf(h, cap.call.key).some((o) => o.endpoint === 'portable-01' && o.purpose === 'resident-audio'), false);
});
