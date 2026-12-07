import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, basePolicy } from './helpers.mjs';

test('重连续传按设备 buffer_chunks 裁剪：超出的旧片段判 missing 并在会话中分类交代，已确认不重发', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy('old-door-b', 'day-a', { buffer_chunks: 2 });
  const { call } = h.legacyRing({ ring: 'ring-buffer', recipient: 'resident-2' });
  h.engine.answerCall(call.key);
  const visitorOffer = h.engine.state.offers[call.visitorOfferId];

  // 席方连续下发 5 段语音，设备均未确认
  for (let chunk = 1; chunk <= 5; chunk++) {
    h.engine.injectSeatMedia(call.key, { chunk, pcm_base64: 'AQAB', duration_ms: 1 });
  }
  let leg = h.engine.getCall(call.key).media.legs[visitorOffer.id];
  for (let chunk = 1; chunk <= 5; chunk++) assert.equal(leg.deliveries[chunk].status, 'sent');

  // 设备重连并重新登录（公布缓冲上限仍为 2）
  h.engine.handleConnectionClose({ connId: 'tcp-old-door-b' });
  h.engine.handleDeviceLogin({
    connId: 'tcp-old-door-b-2', terminal: 'old-door-b', boot: 'day-a',
    features: ['audio', 'display'], buffer_chunks: 2, transport: 'tcp',
  });

  leg = h.engine.getCall(call.key).media.legs[visitorOffer.id];
  assert.equal(leg.deliveries[1].status, 'missing');
  assert.equal(leg.deliveries[2].status, 'missing');
  assert.equal(leg.deliveries[3].status, 'missing');
  assert.equal(leg.deliveries[4].status, 'sent');
  assert.equal(leg.deliveries[5].status, 'sent');

  const gapNotice = h.engine.getCall(call.key).notices.find((n) => n.code === 'reconnect-gap');
  assert.ok(gapNotice);
  assert.deepEqual(gapNotice.categories, { missing: 3, waiting: 2, confirmed: 0 });
  assert.deepEqual(gapNotice.chunks, [1, 2, 3]);

  // 截至第二次重连：首次下发 1..5，窗口补 4/5
  const mediaChunks = h.byOffer(visitorOffer.id).filter((c) => c.frameType === 2).map((c) => c.payload.chunk);
  assert.deepEqual(mediaChunks.sort((a, b) => a - b), [1, 2, 3, 4, 4, 5, 5]);

  // 确认第 4 段后再次重连：已确认的 4 不重发，missing 的 1-3 不重新投递
  h.ack(visitorOffer.id, 4);
  h.engine.handleConnectionClose({ connId: 'tcp-old-door-b-2' });
  h.engine.handleDeviceLogin({
    connId: 'tcp-old-door-b-3', terminal: 'old-door-b', boot: 'day-a',
    features: ['audio', 'display'], buffer_chunks: 2, transport: 'tcp',
  });
  const after = h.engine.getCall(call.key).media.legs[visitorOffer.id];
  assert.equal(after.deliveries[4].status, 'confirmed');
  assert.equal(after.deliveries[1].status, 'missing');
  const latestResend = h.byOffer(visitorOffer.id).slice(-2).map((c) => c.payload.chunk);
  assert.ok(!latestResend.includes(4), '已确认片段不得重发');
  assert.ok(!latestResend.some((c) => [1, 2, 3].includes(c)), '缺失片段不得假装续上');
  const allChunks = h.byOffer(visitorOffer.id).filter((c) => c.frameType === 2).map((c) => c.payload.chunk);
  assert.deepEqual(allChunks.sort((a, b) => a - b), [1, 2, 3, 4, 4, 5, 5, 5]);
});

test('终端切换/跨区移交：旧腿已确认片段继承为已见证且不重发，未确认小段按新端缓冲追赶，超额标 missing', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy('old-door-b', 'day-a', { buffer_chunks: 3 });
  const { call } = h.legacyRing({ ring: 'ring-switch', recipient: 'resident-2' });
  h.engine.answerCall(call.key);

  // 先移交到同地点值守终端 duty-b 并获确认
  const t1 = h.engine.transferCall(call.key, 'duty-b');
  h.report(t1.offer.id, 'accepted');
  const dutyB = t1.offer.id;

  // 访客音频 1..3 到达 duty-b 腿；1、2 被住户端确认
  for (const chunk of [1, 2, 3]) {
    h.engine.handleLegacyAudio(
      { ring: 'ring-switch', chunk, duration_ms: 1, pcm_base64: 'AQABAA==' },
      { connId: 'tcp-old-door-b' },
    );
  }
  h.ack(dutyB, 1);
  h.ack(dutyB, 2);
  // 重复确认不得重复见证
  const dup = h.engine.handleChunkAck({ offer: dutyB, chunk: 1 });
  assert.equal(dup.firstWitness, false);

  // 再中途移交到另一地点 duty-s（缓冲上限 2）：已确认 1、2 继承，未确认 3 追赶
  const t2 = h.engine.transferCall(call.key, 'duty-s');
  h.report(t2.offer.id, 'accepted');
  const dutyS = t2.offer.id;
  const media = h.engine.getCall(call.key).media;
  assert.equal(media.legs[dutyS].deliveries[1].status, 'confirmed');
  assert.equal(media.legs[dutyS].deliveries[2].status, 'confirmed');
  assert.equal(media.legs[dutyS].deliveries[1].inherited, true);
  assert.equal(media.legs[dutyS].deliveries[3].status, 'sent');

  // 发往 duty-s 的追赶命令只有第 3 段；1、2 不重复播放
  const toDutyS = h.byOffer(dutyS).filter((c) => c.frameType === 2).map((c) => c.payload.chunk);
  assert.deepEqual(toDutyS, [3]);

  // 同一呼叫始终只有一个对话，席位在首次移交确认后已交回
  assert.equal(Object.values(h.engine.state.conversations).filter((c) => c.callKey === call.key).length, 1);
  assert.equal(h.engine.state.seat.status, 'free');
  // 旧地点收到幂等结案通知，且只发一次
  const closeToB = h.commandsTo('duty-b').filter((c) => c.payload.action === 'call-close-notice');
  assert.equal(closeToB.length, 1);
});

test('新终端缓冲小于未确认积压时，最旧片段明确判 missing 并给出三类计数', () => {
  const h = createHarness({ policy: basePolicy() });
  h.loginLegacy('old-door-b');
  const { call } = h.legacyRing({ ring: 'ring-gap', recipient: 'resident-2' });
  h.engine.answerCall(call.key);
  // 访客音频 4 段到达服务席腿，均未确认
  for (let chunk = 1; chunk <= 4; chunk++) {
    h.engine.handleLegacyAudio(
      { ring: 'ring-gap', chunk, duration_ms: 1, pcm_base64: 'AA==' },
      { connId: 'tcp-old-door-b' },
    );
  }
  // 切换到缓冲仅 1 的 duty-s（在目的端确认前公布缓冲上限）
  const t = h.engine.transferCall(call.key, 'duty-s');
  h.engine.state.offers[t.offer.id].bufferChunks = 1;
  h.report(t.offer.id, 'accepted');
  const leg = h.engine.getCall(call.key).media.legs[t.offer.id];
  const statuses = Object.values(leg.deliveries).map((d) => d.status).sort();
  assert.deepEqual(statuses, ['missing', 'missing', 'missing', 'sent']);
  const gap = h.engine.getCall(call.key).notices.find((n) => n.code === 'handoff-gap');
  assert.ok(gap);
  assert.equal(gap.categories.missing, 3);
  assert.equal(gap.categories.waiting, 1);
  assert.equal(gap.categories.confirmed, 0);
  // 只有窗口内最新一段被实际发往 duty-s
  assert.deepEqual(h.byOffer(t.offer.id).filter((c) => c.frameType === 2).map((c) => c.payload.chunk), [4]);
});
