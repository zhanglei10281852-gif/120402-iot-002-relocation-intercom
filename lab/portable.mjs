import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export async function sendPortableEvents(url, events) {
  const results = [];
  for (const input of events) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(3000),
    });
    results.push({ status: response.status, response: await response.text() });
    if (!response.ok) break;
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, path] = process.argv.slice(2);
  if (!url || !path || !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) {
    console.error('用法 node lab/portable.mjs <本机接收URL> <字幕终端记录.json>');
    process.exit(2);
  }
  const inputs = JSON.parse(await readFile(path, 'utf8'));
  const replies = await sendPortableEvents(url, inputs);
  for (const reply of replies) console.log(JSON.stringify(reply));
  if (replies.some(({ status }) => status < 200 || status >= 300)) process.exitCode = 1;
}
