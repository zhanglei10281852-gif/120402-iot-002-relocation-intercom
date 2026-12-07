import { createServer } from 'node:net';
import { encodeFrame, FrameReader } from '../lab/codec.mjs';

/**
 * 旧门口机 TCP 网关：实现 README 中的长度前缀帧协议。
 * 设备帧 -> Engine；Engine 的 device-command 事件 -> 写出 type2/type3 帧。
 * 同一 terminal 的多条连接都登记；命令优先发往最近活动连接。
 */
export function createTcpGateway({ engine, host = '127.0.0.1', port = 0, onError = console.error }) {
  const server = createServer((socket) => {
    const connId = `tcp-${socket.remotePort}-${Math.random().toString(36).slice(2, 8)}`;
    const reader = new FrameReader();
    let terminalId = null;
    let seqOut = 0;
    socket.setNoDelay(true);

    const writeFrame = (frameType, payload) => {
      if (socket.destroyed || !socket.writable) return false;
      const frame = encodeFrame(frameType, seqOut++ & 0xffff, payload);
      socket.write(frame);
      return true;
    };

    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = reader.receive(chunk);
      } catch (error) {
        onError(`[tcp] 帧解析失败 ${connId}: ${error.message}`);
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        try {
          handleFrame(frame);
        } catch (error) {
          onError(`[tcp] 处理帧 type=${frame.type} 失败: ${error.stack || error.message}`);
        }
      }
    });

    function handleFrame(frame) {
      const { type, payload } = frame;
      if (type === 1) {
        terminalId = payload.terminal;
        engine.handleDeviceLogin({
          connId, terminal: payload.terminal, boot: payload.boot, tick_ms: payload.tick_ms,
          features: payload.features, buffer_chunks: payload.buffer_chunks, transport: 'tcp',
          remote: `${socket.remoteAddress}:${socket.remotePort}`,
        });
        // 重连恢复：补发该终端离线期间积压的命令（审计中可查 command-sent）
        for (const cmd of engine.queuedCommandsFor(payload.terminal)) {
          if (writeFrame(cmd.frameType, cmd.payload)) engine.commandSent(cmd.cmdId, connId);
        }
      } else if (type === 16) {
        engine.handleLegacyRing(payload, { connId });
      } else if (type === 17) {
        engine.handleOfferReport({
          terminalId, ring: payload.ring, offer: payload.offer,
          kind: payload.kind, tickMs: payload.tick_ms,
        });
      } else if (type === 18) {
        engine.handleLegacyAudio(payload, { connId });
      } else if (type === 19) {
        engine.handleChunkAck({
          terminalId, ring: payload.ring, offer: payload.offer, chunk: payload.chunk,
        });
      } else if (type === 20) {
        engine.handleDeviceHangup({ terminalId, ring: payload.ring, tick_ms: payload.tick_ms });
      } else {
        onError(`[tcp] 未知设备帧类型 ${type}（${connId}）`);
      }
    }

    socket.on('close', () => {
      engine.handleConnectionClose({ connId });
    });
    socket.on('error', (error) => onError(`[tcp] 连接错误 ${connId}: ${error.message}`));

    // 引擎下发的命令：只投递到本连接所属终端的、由本网关持有的 socket
    const onEvent = (event) => {
      if (event.type !== 'device-command') return;
      const cmd = event.data;
      if (cmd.terminalId !== terminalId) return;
      if (cmd.transport === 'http') return;
      const ok = writeFrame(cmd.frameType, cmd.payload);
      if (ok) engine.commandSent(cmd.cmdId, connId);
    };
    engine.on('event', onEvent);
    socket.on('close', () => engine.off('event', onEvent));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({
      server,
      port: server.address().port,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}
