import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, basePolicy } from './helpers.mjs';

test('同一 ring 在重连补报后只对应一通呼叫，重连不产生第二场对话', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy('old-door-b', 'day-a');
  const first = h.legacyRing({ ring: 'ring-19' });
  assert.equal(first.redelivered, false);
  const key = first.call.key;

  // 第一次连接上的媒体片段
  h.engine.handleLegacyAudio(
    { ring: 'ring-19', chunk: 1, duration_ms: 1, pcm_base64: 'AAAAAAAAAAAAAAAAAAAAAA==' },
    { connId: 'tcp-old-door-b' },
  );

  // 旧连接断开、新 TCP 连接登录（同一 boot），设备补报同一按铃
  h.engine.handleConnectionClose({ connId: 'tcp-old-door-b' });
  h.loginLegacy('old-door-b', 'day-a', { connId: 'tcp-old-door-b-2' });
  const redeliver = h.engine.handleLegacyRing(
    { terminal: 'old-door-b', ring: 'ring-19', recipient: 'resident-2', tick_ms: 1080 },
    { connId: 'tcp-old-door-b-2' },
  );
  assert.equal(redeliver.redelivered, true);
  assert.equal(redeliver.call.key, key);
  h.engine.handleLegacyAudio(
    { ring: 'ring-19', chunk: 2, duration_ms: 1, pcm_base64: 'AQABAAEAAQABAAEAAQABAA==' },
    { connId: 'tcp-old-door-b-2' },
  );

  const calls = Object.values(h.engine.state.calls);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.redeliveries.length, 1);
  assert.deepEqual(Object.keys(call.media.chunks).map(Number), [1, 2]);

  // 人工应答一次：只有一个 conversation
  h.engine.answerCall(key, { agent: 'waiter-1' });
  h.engine.answerCall(key, { agent: 'waiter-1' }); // 幂等复用
  assert.equal(Object.values(h.engine.state.conversations).length, 1);
  assert.equal(h.engine.state.seat.status, 'occupied');
});

test('displayed 只证明提示文字显示；未收到 dialog-open/下行确认前不算真正接通', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy();
  const { call } = h.legacyRing({ ring: 'ring-77' });
  h.engine.answerCall(call.key);
  const visitorOffer = h.engine.state.offers[call.visitorOfferId];

  // 访客端回报“人工接入提示已显示”
  h.report(visitorOffer.id, 'displayed');
  let view = h.engine.callView(h.engine.getCall(call.key));
  assert.equal(view.status, 'answered');
  assert.equal(view.advisor.connected, false);
  assert.equal(view.farDialogConfirmed, false);
  assert.match(view.advisor.actions.find((a) => a.key === 'wait-dialog').label, /displayed/);
  assert.equal(view.advisor.responseOwner.kind, 'seat');

  // 服务员发出一段语音，门口机 type19 确认收到 -> 真实接通
  h.engine.injectSeatMedia(call.key, { chunk: 1, pcm_base64: 'AQAB', duration_ms: 1 });
  const downCmd = h.commandsTo('old-door-b').find((c) => c.frameType === 2);
  assert.ok(downCmd);
  h.ack(visitorOffer.id, 1);
  view = h.engine.callView(h.engine.getCall(call.key));
  assert.equal(view.advisor.connected, true);
  assert.equal(view.status, 'connected');
});

test('不支持确认对话的旧门口机始终只能停在 displayed，操作者视图明示未接通与可选方式', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy('old-door-b'); // directory 中 can_confirm_dialog=false
  const { call } = h.legacyRing({ ring: 'ring-legacy-only' });
  h.engine.answerCall(call.key);
  const visitorOffer = h.engine.state.offers[call.visitorOfferId];
  h.report(visitorOffer.id, 'displayed');
  const snap = h.engine.snapshot();
  const view = snap.calls.find((c) => c.key === call.key);
  assert.equal(view.advisor.connected, false);
  const device = snap.devices.find((d) => d.id === 'old-door-b');
  assert.equal(device.canConfirmDialog, false);
  // 仍可发起候接或移交
  assert.ok(view.advisor.actions.some((a) => a.key === 'hold'));
  assert.ok(view.advisor.actions.some((a) => a.key === 'transfer'));
});

test('序号回绕与连接编号不参与来件身份', () => {
  const h = createHarness({ policy: basePolicy() });
  h.engine.handleDeviceLogin({ connId: 'c1', terminal: 'old-door-b', boot: 'b', features: ['audio'], buffer_chunks: 3 });
  const r1 = h.engine.handleLegacyRing({ terminal: 'old-door-b', ring: 'r', recipient: 'resident-2' }, { connId: 'c1' });
  h.engine.handleConnectionClose({ connId: 'c1' });
  h.engine.handleDeviceLogin({ connId: 'c2', terminal: 'old-door-b', boot: 'b', features: ['audio'], buffer_chunks: 3 });
  const r2 = h.engine.handleLegacyRing({ terminal: 'old-door-b', ring: 'r', recipient: 'resident-2' }, { connId: 'c2' });
  assert.equal(r1.call.key, r2.call.key);
  assert.equal(r2.redelivered, true);
});
