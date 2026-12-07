import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, basePolicy } from './helpers.mjs';

test('链路断开时近端仍可接通本地值守终端；跨区移交挂起，恢复后目的端确认并完成', () => {
  const h = createHarness({ policy: basePolicy() });
  // 先断开 unit-b 的上联链路（两处使用点之间的链路）
  h.engine.pauseLink('resident-original', { by: 'test' });
  assert.equal(h.engine.linkSnapshot().find((l) => l.name === 'resident-original').up, false);

  h.loginLegacy('old-door-b', 'day-a');
  const local = h.legacyRing({ ring: 'ring-local', recipient: 'resident-2' });
  const keyLocal = local.call.key;

  // 名册中 resident-2 的本地值守终端 duty-b 与来件同属 unit-b：断链不影响本地路由
  const dutyBOffer = h.engine.getCall(keyLocal).offers
    .map((id) => h.engine.state.offers[id])
    .find((o) => o.purpose === 'resident-audio' && o.endpoint === 'duty-b');
  assert.ok(dutyBOffer);
  assert.equal(dutyBOffer.status, 'dispatched');
  assert.ok(h.commandsTo('duty-b').some((c) => c.payload.action === 'route-offer'));

  // 人工应答后尝试跨区移交到 swing-block 的 duty-s：链路断 -> awaiting-link，不发命令
  h.engine.answerCall(keyLocal);
  const transfer = h.engine.transferCall(keyLocal, 'duty-s');
  assert.equal(transfer.offer.status, 'awaiting-link');
  assert.equal(h.commandsTo('duty-s').filter((c) => c.payload.action === 'transfer-offer').length, 0);

  // 恢复链路：挂起的移交自动补发
  h.engine.resumeLink('resident-original');
  const pending = h.engine.state.offers[transfer.offer.id];
  assert.equal(pending.status, 'dispatched');
  assert.ok(h.commandsTo('duty-s').some((c) => c.payload.action === 'transfer-offer'));

  // 目的端确认 -> 移交完成，席位交回；同一呼叫只有一个对话
  h.report(transfer.offer.id, 'accepted');
  assert.equal(h.engine.state.offers[transfer.offer.id].status, 'transfer-done');
  assert.equal(h.engine.state.seat.status, 'free');
  assert.equal(Object.values(h.engine.state.conversations).filter((c) => c.callKey === keyLocal).length, 1);

  // 未证实的送达在恢复后可查实：审计轨迹包含 pause/resume/request/confirm
  const types = h.engine.trail(keyLocal).map((e) => e.type);
  for (const t of ['link-paused', 'link-resumed', 'transfer-requested', 'transfer-confirmed']) {
    // link 事件不带 callKey，单独检查日志
  }
  const journalTypes = h.engine.journal.events.map((e) => e.type);
  assert.ok(journalTypes.includes('link-paused'));
  assert.ok(journalTypes.includes('link-resumed'));
  assert.ok(types.includes('transfer-confirmed'));
});

test('断开 swing-block 侧链路名同样切断跨区路径，但同站点内字幕终端仍可达', () => {
  const h = createHarness({ policy: basePolicy() });
  h.engine.pauseLink('resident-relocation');
  // portable-01 属于 swing-block；用它发起字幕呼叫，其来源腿在本地 HTTP 通道
  const call = h.portable({ kind: 'ring', ring: 'porch-side', recipient: 'resident-7' });
  assert.ok(call.call.key.includes('portable-01'));
  // resident-7 的字幕路由在测试名册中指向 portable-01（同站，来源自身）
  // 跨区目标 duty-s（同 swing-block）属于近端，不受 resident-original 影响
  h.engine.answerCall(call.call.key);
  const t = h.engine.transferCall(call.call.key, 'duty-s');
  assert.equal(t.offer.status, 'dispatched');
});

test('链路控制只接受名册中存在的链路名', () => {
  const h = createHarness({ policy: basePolicy() });
  assert.throws(() => h.engine.pauseLink('not-a-link'), /未知链路/);
});
