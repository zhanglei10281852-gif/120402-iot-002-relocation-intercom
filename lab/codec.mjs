import { TextDecoder } from 'node:util';

const decoder = new TextDecoder('utf-8', { fatal: true });
export const MAX_PAYLOAD = 4096;

export function encodeFrame(type, seq, payload) {
  if (!Number.isInteger(type) || type < 1 || type > 255) throw new RangeError('终端帧类型越界');
  if (!Number.isInteger(seq) || seq < 0 || seq > 65535) throw new RangeError('终端帧序号越界');
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  if (data.length > MAX_PAYLOAD) throw new RangeError('终端帧超过传输上限');
  const header = Buffer.alloc(5);
  header.writeUInt16BE(data.length, 0);
  header.writeUInt8(type, 2);
  header.writeUInt16BE(seq, 3);
  return Buffer.concat([header, data]);
}

export class FrameReader {
  #waiting = Buffer.alloc(0);

  receive(chunk) {
    this.#waiting = Buffer.concat([this.#waiting, chunk]);
    const frames = [];
    while (this.#waiting.length >= 5) {
      const count = this.#waiting.readUInt16BE(0);
      if (count === 0 || count > MAX_PAYLOAD) throw new RangeError('终端帧长度无效');
      const limit = 5 + count;
      if (this.#waiting.length < limit) break;
      const type = this.#waiting.readUInt8(2);
      if (type === 0) throw new RangeError('终端帧类型无效');
      const seq = this.#waiting.readUInt16BE(3);
      const payload = JSON.parse(decoder.decode(this.#waiting.subarray(5, limit)));
      this.#waiting = this.#waiting.subarray(limit);
      frames.push({ type, seq, payload });
    }
    return frames;
  }
}
