import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { encodeFrame, FrameReader } from './codec.mjs';

const [portArg, path] = process.argv.slice(2);
const port = Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !path) {
  console.error('用法 node lab/feed.mjs <端口> <旧门口机记录.json>');
  process.exit(2);
}
const entries = JSON.parse(await readFile(path, 'utf8'));
let socket;
for (const event of entries) {
  if (event.wait_ms) await wait(event.wait_ms);
  if (event.action === 'open') {
    socket = createConnection({ host: '127.0.0.1', port });
    const reader = new FrameReader();
    socket.on('data', (chunk) => {
      for (const frame of reader.receive(chunk)) console.log(JSON.stringify(frame));
    });
    await once(socket, 'connect');
  } else if (event.action === 'close') {
    const closed = once(socket, 'close');
    socket.destroy();
    await closed;
    socket = undefined;
  } else if (event.action === 'frame' && socket) {
    const frame = encodeFrame(event.type, event.seq, event.payload);
    const chunks = event.split_at ? [frame.subarray(0, event.split_at), frame.subarray(event.split_at)] : [frame];
    for (const chunk of chunks) {
      await new Promise((resolve, reject) => socket.write(chunk, (error) => error ? reject(error) : resolve()));
    }
  } else {
    throw new Error('无法执行旧门口机动作 ' + event.action);
  }
}
if (socket) socket.end();
