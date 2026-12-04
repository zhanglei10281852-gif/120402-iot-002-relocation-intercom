import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PAYLOAD, encodeFrame, FrameReader } from './codec.mjs';

test('终端 UTF-8 帧跨分片接收，合并帧仍分别交付到上层', () => {
  const item = { visitor: '访客-1' };
  const first = encodeFrame(16, 65535, item);
  const second = encodeFrame(16, 0, { visitor: '访客-2' });
  const reader = new FrameReader();
  assert.deepEqual(reader.receive(first.subarray(0, 9)), []);
  assert.deepEqual(reader.receive(Buffer.concat([first.subarray(9), second])), [
    { type: 16, seq: 65535, payload: item },
    { type: 16, seq: 0, payload: { visitor: '访客-2' } },
  ]);
});

test('终端传输拒绝超出长度上限、空帧和越界序号', () => {
  const reader = new FrameReader();
  assert.throws(() => encodeFrame(16, 65536, {}), RangeError);
  assert.throws(() => encodeFrame(16, 1, { payload: 'x'.repeat(MAX_PAYLOAD) }), RangeError);
  assert.throws(() => reader.receive(Buffer.alloc(5)), RangeError);
});
