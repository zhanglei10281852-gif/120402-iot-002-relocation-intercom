import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameReader } from './codec.mjs';

test('旧门口机在两个真实连接中补报按铃，原媒体分片未合并成另一通来电', { timeout: 4000 }, async () => {
  const sessions = [];
  const server = createServer((socket) => {
    const reader = new FrameReader();
    const frames = [];
    sessions.push(frames);
    socket.on('data', (data) => frames.push(...reader.receive(data)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const feed = spawn(process.execPath, ['lab/feed.mjs', String(server.address().port), 'fixtures/legacy-call.json'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const errors = [];
  feed.stderr.on('data', (chunk) => errors.push(chunk));
  try {
    const [code] = await once(feed, 'close');
    assert.equal(code, 0, Buffer.concat(errors).toString());
    assert.equal(sessions.length, 2);
    assert.deepEqual(sessions[0][1], sessions[1][1]);
    assert.equal(sessions[0][0].payload.boot, sessions[1][0].payload.boot);
    for (const { payload } of sessions.flat().filter((frame) => frame.type === 18)) {
      assert.equal(Buffer.from(payload.pcm_base64, 'base64').length, 16 * payload.duration_ms);
    }
  } finally {
    feed.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});
