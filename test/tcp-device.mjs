import { createConnection } from 'node:net';
import { once } from 'node:events';
import { encodeFrame, FrameReader } from '../lab/codec.mjs';

/** 测试用旧门口机模拟端：真实 TCP + 项目帧编解码，可收帧/发帧/断线重连。 */
export async function connectTcpDevice(port, options = {}) {
  const {
    terminal = 'old-door-b', boot = 'day-test', bufferChunks = 3,
    features = ['audio', 'display'], host = '127.0.0.1', login = true,
  } = options;
  const socket = createConnection({ host, port });
  const reader = new FrameReader();
  const frames = [];
  const waiters = [];
  let seq = 0;

  socket.on('data', (chunk) => {
    let received;
    try { received = reader.receive(chunk); } catch (error) { socket.emit('frame-error', error); return; }
    for (const frame of received) {
      frames.push(frame);
      for (const waiter of waiters) {
        if (waiter.predicate(frame)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    }
  });
  socket.on('error', () => {});
  await once(socket, 'connect');

  const api = {
    socket, frames,
    send(type, payload, useSeq = null) {
      const frame = encodeFrame(type, useSeq ?? (seq++ & 0xffff), payload);
      socket.write(frame);
      return frame;
    },
    login(overrides = {}) {
      return api.send(1, {
        terminal, boot, tick_ms: 1000, features, buffer_chunks: bufferChunks, ...overrides,
      }, 0);
    },
    ring(payload) {
      return api.send(16, { ring: 'ring-1', recipient: 'resident-2', tick_ms: 1080, ...payload });
    },
    report(offer, kind, extra = {}) {
      return api.send(17, { ring: 'ring-1', offer, kind, tick_ms: 1100, ...extra });
    },
    audioChunk(chunk, pcmBase64 = 'AAAAAAAAAAAAAAAAAAAAAA==', durationMs = 1) {
      return api.send(18, { ring: 'ring-1', chunk, duration_ms: durationMs, pcm_base64: pcmBase64 });
    },
    ack(offer, chunk, ring = 'ring-1') {
      return api.send(19, { ring, offer, chunk });
    },
    hangup(ring = 'ring-1') {
      return api.send(20, { ring, tick_ms: 2000 });
    },
    waitFor(predicate, timeoutMs = 5000) {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error('等待设备帧超时: ' + predicate.toString().slice(0, 80)));
        }, timeoutMs);
        waiters.push({
          predicate: (f) => {
            const hit = predicate(f);
            if (hit) clearTimeout(timer);
            return hit;
          },
          resolve: (f) => { clearTimeout(timer); resolve(f); },
        });
      });
    },
    async close() {
      if (!socket.destroyed) {
        const closed = once(socket, 'close').catch(() => {});
        socket.destroy();
        await closed;
      }
    },
  };
  if (login) api.login();
  return api;
}
