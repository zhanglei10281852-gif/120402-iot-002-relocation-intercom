#!/usr/bin/env node
/**
 * 服务席命令行客户端（模拟人工操作）。
 * 用法: node lab/seat.mjs [--url http://127.0.0.1:9101] <命令> [参数...]
 * 命令: status | calls | answer <key> [mode] | hold <key> | resume <key> |
 *       transfer <key> <endpoint> | reroute <key> [endpoint] | hangup <key> |
 *       links | pause <link> | resume-link <link> | policy | set-policy <json> [next-shift] |
 *       shift | audit <key> | watch
 */
const args = process.argv.slice(2);
let base = process.env.INTERCOM_HTTP_URL ?? 'http://127.0.0.1:9101';
if (args[0] === '--url') { base = args[1]; args.splice(0, 2); }
const [cmd, ...rest] = args;

async function call(path, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('失败:', res.status, data.error ?? JSON.stringify(data));
    process.exitCode = 1;
    return null;
  }
  return data;
}

const enc = encodeURIComponent;
switch (cmd) {
  case 'status': {
    const s = await call('/api/state');
    if (s) {
      console.log(`班次 ${s.shift} 口径 v${s.policy.version} ${s.policy.label}`);
      console.log('席位:', s.seat.status, s.seat.conversation?.callKey ?? '');
      console.log('链路:', s.links.map((l) => `${l.name}=${l.up ? '通' : '断'}`).join(' '));
      for (const c of s.calls.slice(0, 10)) {
        console.log(`- [${c.status}] ${c.key} 收件=${c.recipientId} 接通=${c.advisor.connected} 回应=${c.advisor.responseOwner?.label ?? '-'}`);
        for (const a of c.advisor.actions.filter((a) => !a.disabled)) console.log(`    可操作: ${a.label} -> ${a.path ?? a.key}`);
      }
    }
    break;
  }
  case 'calls': {
    const r = await call('/api/calls');
    if (r) for (const c of r.calls) console.log(`${c.status}\t${c.key}\t${c.recipientId}\tconnected=${c.advisor.connected}`);
    break;
  }
  case 'answer': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/answer`, { mode: rest[1] }), null, 2)); break;
  case 'hold': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/hold`, {}), null, 2)); break;
  case 'resume': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/resume`, {}), null, 2)); break;
  case 'transfer': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/transfer`, { targetEndpoint: rest[1] }), null, 2)); break;
  case 'reroute': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/reroute`, { targetEndpoint: rest[1] ?? null }), null, 2)); break;
  case 'hangup': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/hangup`, {}), null, 2)); break;
  case 'links': { const s = await call('/api/state'); if (s) console.log(s.links); break; }
  case 'pause': console.log(JSON.stringify(await call(`/api/links/${enc(rest[0])}/pause`, {}))); break;
  case 'resume-link': console.log(JSON.stringify(await call(`/api/links/${enc(rest[0])}/resume`, {}))); break;
  case 'policy': { const s = await call('/api/state'); if (s) console.log(JSON.stringify({ policy: s.policy, pendingPolicy: s.pendingPolicy }, null, 2)); break; }
  case 'set-policy': console.log(JSON.stringify(await call('/api/policy', { patch: JSON.parse(rest[0]), effective: rest[1] ?? 'now' }), null, 2)); break;
  case 'shift': console.log(JSON.stringify(await call('/api/shifts/advance', {}), null, 2)); break;
  case 'audit': console.log(JSON.stringify(await call(`/api/calls/${enc(rest[0])}/audit`), null, 2)); break;
  case 'watch': {
    const res = await fetch(base + '/api/seat/events');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop();
      for (const chunk of chunks) {
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (line) { const ev = JSON.parse(line.slice(6)); if (ev.type !== 'hello') console.log(ev.seq ?? '', ev.type, JSON.stringify(ev.data).slice(0, 300)); }
      }
    }
    break;
  }
  default:
    console.log('未知命令。见文件头用法。');
    process.exit(2);
}
