import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Directory } from '../src/directory.mjs';
import { Journal } from '../src/journal.mjs';
import { Engine } from '../src/engine.mjs';
import { LAB_DIRECTORY, basePolicy } from './helpers.mjs';
import { auditReport } from '../src/audit.mjs';

function freshEngine(file, now = 1_000_000) {
  const directory = new Directory(structuredClone(LAB_DIRECTORY));
  const journal = new Journal(file);
  const engine = new Engine({ directory, journal, now: () => now, policy: basePolicy({ holdResolveMs: 400 }) });
  return { engine, journal, directory };
}

test('事件日志持久化：重启后恢复呼叫/席位/字幕修订，旧 ring 补报去重，新呼叫照常办理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intercom-persist-'));
  const file = join(dir, 'events.log');
  try {
    // 第一次“服务进程”
    const first = freshEngine(file);
    const h = first.engine;
    h.handleDeviceLogin({ connId: 'tcp-1', terminal: 'old-door-b', boot: 'day-a', features: ['audio'], buffer_chunks: 3, transport: 'tcp' });
    const ring = h.handleLegacyRing({ terminal: 'old-door-b', ring: 'ring-persist', recipient: 'resident-2' }, { connId: 'tcp-1' });
    const key = ring.call.key;
    h.answerCall(key, { agent: 'waiter-1' });
    h.requestHold(key);
    const holdOffer = h.state.conversations[h.getCall(key).conversationId].hold.offerId;
    h.handleOfferReport({ offer: holdOffer, kind: 'accepted' });
    h.handlePortableEvent({ kind: 'ring', device: 'portable-01', boot: 'day-a', ring: 'porch-persist', recipient: 'resident-7' });
    h.handlePortableEvent({ kind: 'caption', device: 'portable-01', boot: 'day-a', ring: 'porch-persist', chunk: 1, revision: 1, caption: '初版' });
    h.handlePortableEvent({ kind: 'caption', device: 'portable-01', boot: 'day-a', ring: 'porch-persist', chunk: 1, revision: 2, caption: '修订版' });
    assert.equal(h.state.seat.status, 'free'); // 候接确认后席位交回

    // “重启服务”：新 Journal 读同一文件并重放
    const second = freshEngine(file);
    const e2 = second.engine;
    assert.ok(e2.getCall(key), '旧呼叫应从日志恢复');
    assert.equal(Object.keys(e2.state.calls).length, 2);
    const restoredA = e2.getCall(key);
    assert.equal(restoredA.status, 'held');
    assert.equal(restoredA.conversationId, first.engine.getCall(key).conversationId);
    assert.equal(e2.state.seat.status, 'free');
    const restoredB = e2.getCall(`portable-01:day-a:porch-persist`);
    assert.equal(restoredB.media.chunks[1].current.text, '修订版');
    // 审计报告可在重启后生成
    const report = auditReport(e2, key);
    assert.equal(report.found, true);
    assert.ok(report.seatTimeline.some((e) => e.type === 'hold-confirmed'));

    // 设备在重启后用同一 boot/ring 补报 -> 仍去重，不产生第二通
    e2.handleDeviceLogin({ connId: 'tcp-2', terminal: 'old-door-b', boot: 'day-a', features: ['audio'], buffer_chunks: 3, transport: 'tcp' });
    const redeliver = e2.handleLegacyRing({ terminal: 'old-door-b', ring: 'ring-persist', recipient: 'resident-2' }, { connId: 'tcp-2' });
    assert.equal(redeliver.redelivered, true);
    assert.equal(Object.keys(e2.state.calls).length, 2);

    // 重启后仍能办理下一通新电话
    const next = e2.handleLegacyRing({ terminal: 'old-door-b', ring: 'ring-after-restart', recipient: 'resident-7' }, { connId: 'tcp-2' });
    assert.equal(next.redelivered, false);
    assert.equal(Object.keys(e2.state.calls).length, 3);
    assert.doesNotThrow(() => e2.answerCall(next.call.key));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Journal 逐行 JSONL 可被离线审计工具读取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intercom-journal-'));
  const file = join(dir, 'events.log');
  try {
    const { engine } = freshEngine(file);
    engine.handlePortableEvent({ kind: 'ring', device: 'portable-01', boot: 'b', ring: 'r1', recipient: 'resident-7' });
    const events = Journal.readFile(file);
    assert.ok(events.length >= 2);
    assert.equal(events[0].type, 'device-seen'); // portable ring 前先刷新设备
    assert.ok(events.some((e) => e.type === 'ring-received'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
