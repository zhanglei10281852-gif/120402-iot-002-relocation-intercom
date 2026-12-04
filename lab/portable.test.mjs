import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendPortableEvents } from './portable.mjs';

test('便携端将同一片段先后两个版本作为独立 HTTP 来件提交', { timeout: 3000 }, async () => {
  const incoming = [];
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const bytes of request) parts.push(bytes);
    incoming.push(JSON.parse(Buffer.concat(parts).toString('utf8')));
    response.writeHead(202);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const inputs = JSON.parse(await readFile('fixtures/portable-call.json', 'utf8'));
    const results = await sendPortableEvents('http://127.0.0.1:' + server.address().port, inputs);
    assert.deepEqual(incoming, inputs);
    assert.deepEqual(results.map(({ status }) => status), [202, 202, 202, 202]);
    const captions = incoming.filter(({ kind }) => kind === 'caption');
    assert.equal(captions[0].chunk, captions[1].chunk);
    assert.ok(captions[0].revision < captions[1].revision);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
