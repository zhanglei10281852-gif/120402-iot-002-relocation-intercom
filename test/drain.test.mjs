import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, basePolicy } from './helpers.mjs';

test('HTTP 终端命令队列：drain 返回带 cmdId 的命令并标记 returned，重复拉取不重发', () => {
  const h = createHarness({ policy: basePolicy(), autoSend: false });
  h.portable({ kind: 'ring', ring: 'porch-drain', recipient: 'resident-7' });

  const first = h.engine.drainHttpCommands('portable-01');
  assert.ok(first.length >= 1);
  for (const cmd of first) {
    assert.ok(typeof cmd.cmdId === 'string' && cmd.cmdId.startsWith('cmd-'));
    assert.ok(cmd.payload && cmd.frameType);
  }
  // 命令已交接给 HTTP 响应/轮询：再次拉取为空，不会在后续 POST 中重复携带
  const second = h.engine.drainHttpCommands('portable-01');
  assert.deepEqual(second, []);

  // 事件日志中留下 command-returned 痕迹，重启重放后状态一致
  assert.ok(h.engine.journal.events.some((e) => e.type === 'command-returned'));
});

test('HTTP 命令队列按终端隔离：只拉取指定设备的积压命令', () => {
  const h = createHarness({ policy: basePolicy(), autoSend: false });
  h.portable({ kind: 'ring', ring: 'porch-drain2', recipient: 'resident-7' });
  h.loginLegacy('old-door-b');
  h.legacyRing({ ring: 'ring-drain', recipient: 'resident-2' });

  const portableQueue = h.engine.drainHttpCommands('portable-01');
  assert.ok(portableQueue.length >= 1);
  // old-door-b 的 TCP 命令仍在队列（由 TCP 网关投递），未被便携端 drain 带走
  const tcpQueued = h.engine.queuedCommandsFor('old-door-b');
  assert.ok(tcpQueued.length >= 1);
  assert.ok(tcpQueued.every((c) => c.terminalId === 'old-door-b'));
});
