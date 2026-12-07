import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { connectTcpDevice } from './tcp-device.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolvePort(p));
    });
  });
}

async function waitHealth(base, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return;
    } catch (error) { lastError = error; }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('服务未就绪: ' + (lastError?.message ?? 'timeout'));
}

function startServer({ dataDir, tcpPort, httpPort, directory }) {
  const args = [
    'server.mjs',
    '--tcp-port', String(tcpPort),
    '--http-port', String(httpPort),
    '--data-dir', dataDir,
  ];
  if (directory) args.push('--directory', directory);
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stdout.on('data', (c) => logs.push(c.toString()));
  child.stderr.on('data', (c) => logs.push(c.toString()));
  return {
    child,
    logs,
    base: `http://127.0.0.1:${httpPort}`,
    async stop() {
      if (child.killed || child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

async function api(base, path, body, method) {
  const res = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function waitForCall(base, key, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { data, status } = await api(base, '/api/calls/' + encodeURIComponent(key));
    if (status === 200 && data && Array.isArray(data.offers)) return data;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('等待呼叫出现超时: ' + key);
}

function runLab(script, args) {
  const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', (c) => out.push(c.toString()));
  child.stderr.on('data', (c) => err.push(c.toString()));
  return { child, out: () => out.join(''), err: () => err.join('') };
}

test('随项目两类设备脚本接入真实服务：补报去重、字幕修订、HTTP 席位争用、重启续办与离线审计', { timeout: 40000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'intercom-e2e-'));
  const tcpPort = await freePort();
  const httpPort = await freePort();
  const server = startServer({ dataDir, tcpPort, httpPort });
  try {
    await waitHealth(server.base);

    // 两处使用点分别启动：旧门口机 TCP 联调脚本（内部两次连接补报同一 ring）
    const feed = runLab('lab/feed.mjs', [String(tcpPort), 'fixtures/legacy-call.json']);
    const feedExit = once(feed.child, 'close');
    // 便携终端 HTTP 联调脚本（4 个事件，含同 chunk 两修订）
    const portable = runLab('lab/portable.mjs', [server.base + '/api/portable/events', 'fixtures/portable-call.json']);
    const portableExit = once(portable.child, 'close');
    const [feedCode] = await feedExit;
    const [portableCode] = await portableExit;
    assert.equal(feedCode, 0, feed.err());
    assert.equal(portableCode, 0, portable.err());

    const keyA = 'old-door-b:day-a:ring-19';
    const keyB = 'portable-01:day-a:porch-5';
    const callA = await waitForCall(server.base, keyA);
    const callB = await waitForCall(server.base, keyB);

    // 同一 ring 两次连接 -> 一通呼叫、一次补报、两段媒体
    assert.equal(callA.redeliveries.length, 1);
    assert.deepEqual(callA.mediaSummary.sourceChunks, 2);
    // 字幕同 chunk 修订保留最新文本
    const detailB = (await api(server.base, '/api/calls/' + encodeURIComponent(keyB))).data;
    // callView 不直接带 media.chunks；用 audit 核对
    const auditB = (await api(server.base, '/api/calls/' + encodeURIComponent(keyB) + '/audit')).data;
    const captionChunk = auditB.chunks.find((c) => c.chunk === 1);
    assert.equal(captionChunk.current.text, '请到周转房东门');
    assert.equal(captionChunk.revisions.length, 2);

    // 便携脚本的每个 POST 都得到 202
    const replies = portable.out().trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(replies.length, 4);
    assert.deepEqual(replies.map((r) => r.status), [202, 202, 202, 202]);

    // 真实 HTTP 上的席位争用与候接协调
    const ansA = await api(server.base, `/api/calls/${encodeURIComponent(keyA)}/answer`, { agent: 'e2e-waiter' });
    assert.equal(ansA.status, 200, JSON.stringify(ansA.data));
    const ansB = await api(server.base, `/api/calls/${encodeURIComponent(keyB)}/answer`, {});
    assert.equal(ansB.status, 409);
    assert.equal(ansB.data.code, 'SEAT_BUSY');

    const hold = await api(server.base, `/api/calls/${encodeURIComponent(keyA)}/hold`, {});
    assert.equal(hold.status, 200);
    const holdOfferId = hold.data.result.hold.offerId;
    // 仅 API 模拟终端确认候接（真实设备回报路径在第二个测试覆盖）
    const confirmHold = await api(server.base, `/api/offers/${encodeURIComponent(holdOfferId)}/confirm`, { kind: 'accepted' });
    assert.equal(confirmHold.status, 200);
    const seatAfterHold = (await api(server.base, '/api/state')).data.seat;
    assert.equal(seatAfterHold.status, 'free');

    const ansB2 = await api(server.base, `/api/calls/${encodeURIComponent(keyB)}/answer`, {});
    assert.equal(ansB2.status, 200, JSON.stringify(ansB2.data));
    const state = (await api(server.base, '/api/state')).data;
    assert.equal(state.seat.status, 'occupied');
    assert.equal(state.seat.conversation.callKey, keyB);

    // 链路可单独断开/恢复
    const pause = await api(server.base, '/api/links/resident-original/pause', {});
    assert.equal(pause.status, 200);
    assert.ok(pause.data.links.find((l) => l.name === 'resident-original').up === false);
    await api(server.base, '/api/links/resident-original/resume', {});

    // 事后核对报告包含实际走向分段
    const auditA = (await api(server.base, '/api/calls/' + encodeURIComponent(keyA) + '/audit')).data;
    assert.equal(auditA.found, true);
    assert.ok(auditA.offers.some((o) => o.purpose === 'visitor-leg'));
    assert.ok(auditA.seatTimeline.some((e) => e.type === 'hold-confirmed'));

    await server.stop();

    // 重启服务（新端口、同一事件日志）：历史恢复，且能办理下一通联络
    const tcpPort2 = await freePort();
    const httpPort2 = await freePort();
    const server2 = startServer({ dataDir, tcpPort: tcpPort2, httpPort: httpPort2 });
    try {
      await waitHealth(server2.base);
      const restored = (await api(server2.base, '/api/state')).data;
      const keys = restored.calls.map((c) => c.key);
      assert.ok(keys.includes(keyA));
      assert.ok(keys.includes(keyB));
      const newRing = await api(server2.base, '/api/portable/events', {
        kind: 'ring', device: 'portable-01', boot: 'day-b', ring: 'porch-after-restart',
        recipient: 'resident-7', tick_ms: 999,
      });
      assert.equal(newRing.status, 202);
      const newKey = 'portable-01:day-b:porch-after-restart';
      const newCall = await waitForCall(server2.base, newKey);
      assert.ok(newCall);

      // 离线审计 CLI 直接读事件日志
      const auditCli = runLab('lab/audit.mjs', [join(dataDir, 'events.log')]);
      const [cliCode] = await once(auditCli.child, 'close');
      assert.equal(cliCode, 0, auditCli.err());
      assert.ok(auditCli.out().includes(keyA));
      assert.ok(auditCli.out().includes(keyB));
    } finally {
      await server2.stop();
    }
  } finally {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('真实 TCP 设备：displayed 与 dialog-open 不一致、type19 确认接通、断线重连补报去重、断链期间跨区移交挂起恢复后确认', { timeout: 30000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'intercom-e2e2-'));
  const tcpPort = await freePort();
  const httpPort = await freePort();
  const server = startServer({ dataDir, tcpPort, httpPort });
  let device;
  try {
    await waitHealth(server.base);
    device = await connectTcpDevice(tcpPort, { terminal: 'old-door-b', boot: 'day-e2e', bufferChunks: 3 });

    const key = 'old-door-b:day-e2e:ring-e2e';
    device.ring({ ring: 'ring-e2e', recipient: 'resident-2' });
    const call = await waitForCall(server.base, key);
    const visitorOffer = call.offers.find((o) => o.purpose === 'visitor-leg').id;

    // 人工应答 -> 设备收到人工接入提示；只回报 displayed
    await api(server.base, `/api/calls/${encodeURIComponent(key)}/answer`, { agent: 'e2e-tcp' });
    const promptFrame = await device.waitFor((f) => f.type === 3 && f.payload.action === 'answer-prompt', 5000);
    assert.equal(promptFrame.payload.offer, visitorOffer);
    device.report(visitorOffer, 'displayed', { ring: 'ring-e2e' });
    let view = (await api(server.base, '/api/calls/' + encodeURIComponent(key))).data;
    assert.equal(view.advisor.connected, false);
    assert.equal(view.visitorPromptState, 'displayed');

    // 席方语音下行 -> 设备 type19 确认 -> 真正接通
    const media = await api(server.base, `/api/calls/${encodeURIComponent(key)}/seat-media`, {
      chunk: 1, pcm_base64: 'AQABAAEAAQABAAEAAQABAA==', duration_ms: 1,
    });
    assert.equal(media.status, 200);
    const downFrame = await device.waitFor((f) => f.type === 2 && f.payload.chunk === 1, 5000);
    assert.equal(downFrame.payload.offer, visitorOffer);
    device.ack(visitorOffer, 1, 'ring-e2e');
    await waitForCondition(async () => {
      const v = (await api(server.base, '/api/calls/' + encodeURIComponent(key))).data;
      return v.advisor.connected === true;
    }, 5000);

    // 断线 + 重连 + 补报同一 ring：仍只有一通呼叫
    await device.close();
    await new Promise((r) => setTimeout(r, 150));
    device = await connectTcpDevice(tcpPort, { terminal: 'old-door-b', boot: 'day-e2e', bufferChunks: 3 });
    device.ring({ ring: 'ring-e2e', recipient: 'resident-2' });
    await new Promise((r) => setTimeout(r, 200));
    const restored = (await api(server.base, '/api/calls/' + encodeURIComponent(key))).data;
    assert.equal(restored.redeliveries.length, 1);
    const state = (await api(server.base, '/api/state')).data;
    assert.equal(state.calls.filter((c) => c.key === key).length, 1);

    // 断开跨区链路后移交到 swing-block 的便携字幕端 -> awaiting-link
    await api(server.base, '/api/links/resident-original/pause', {});
    const transfer = await api(server.base, `/api/calls/${encodeURIComponent(key)}/transfer`, { targetEndpoint: 'portable-01' });
    assert.equal(transfer.status, 200);
    assert.equal(transfer.data.result.offer.status, 'awaiting-link');
    const pollWhileDown = await api(server.base, '/api/portable/portable-01/poll');
    assert.equal(pollWhileDown.data.commands.some((c) => c.payload.action === 'transfer-offer'), false);

    // 恢复链路 -> 移交命令进入 HTTP 队列，便携端轮询取得并回报 accepted
    await api(server.base, '/api/links/resident-original/resume', {});
    let transferCmd;
    await waitForCondition(async () => {
      const poll = await api(server.base, '/api/portable/portable-01/poll');
      const cmd = poll.data.commands.find((c) => c.payload.action === 'transfer-offer');
      if (cmd) { transferCmd = cmd; return true; }
      return false;
    }, 5000);
    const transferOfferId = transferCmd.payload.offer;
    const report = await api(server.base, '/api/portable/events', {
      kind: 'report', device: 'portable-01', boot: 'day-a', ring: 'ring-e2e',
      offer: transferOfferId, reportKind: 'accepted', tick_ms: 5000,
    });
    assert.equal(report.status, 202);
    await waitForCondition(async () => {
      const a = (await api(server.base, '/api/calls/' + encodeURIComponent(key) + '/audit')).data;
      return a.offers.some((o) => o.id === transferOfferId && o.status === 'transfer-done');
    }, 5000);
    const finalState = (await api(server.base, '/api/state')).data;
    assert.equal(finalState.seat.status, 'free'); // 目的端确认后服务席交回
  } finally {
    await device?.close().catch(() => {});
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function waitForCondition(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { if (await predicate()) return; } catch (error) { last = error; }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('条件等待超时: ' + (last?.message ?? ''));
}
