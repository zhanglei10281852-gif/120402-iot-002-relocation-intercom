import { createServer } from 'node:http';
import { renderDashboard } from './dashboard.mjs';
import { auditReport } from './audit.mjs';

const MAX_BODY = 2 * 1024 * 1024;

function sendJson(response, status, body) {
  const text = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  response.end(text);
}

async function readJson(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('请求体超过上限'), { status: 413 });
    parts.push(chunk);
  }
  if (parts.length === 0) return {};
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export function createHttpApi({ engine, host = '127.0.0.1', port = 0 }) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;
    const seg = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    try {
      // 仪表盘
      if (request.method === 'GET' && (pathname === '/' || pathname === '/ui' || pathname === '/index.html')) {
        const html = renderDashboard();
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(html);
        return;
      }

      if (request.method === 'GET' && pathname === '/api/health') {
        sendJson(response, 200, { ok: true, ts: Date.now(), calls: Object.keys(engine.state.calls).length });
        return;
      }

      if (request.method === 'GET' && pathname === '/api/state') {
        sendJson(response, 200, engine.snapshot());
        return;
      }

      // 便携终端事件入口（lab/portable.mjs 逐事件 POST）
      if (request.method === 'POST' && (pathname === '/api/portable/events' || pathname === '/api/devices/portable/events')) {
        const body = await readJson(request);
        const events = Array.isArray(body) ? body : [body];
        const results = [];
        const devices = new Set();
        for (const event of events) {
          if (!event || typeof event !== 'object') {
            results.push({ accepted: false, error: 'bad-event' });
            continue;
          }
          if (event.device) devices.add(event.device);
          try {
            results.push(engine.handlePortableEvent(event));
          } catch (error) {
            results.push({ accepted: false, error: error.message });
          }
        }
        const commands = [];
        for (const deviceId of devices) commands.push(...engine.drainHttpCommands(deviceId));
        sendJson(response, 202, { accepted: true, count: events.length, results, commands });
        return;
      }

      const pollMatch = pathname.match(/^\/api\/portable\/([^/]+)\/poll$/);
      if (request.method === 'GET' && pollMatch) {
        sendJson(response, 200, { commands: engine.drainHttpCommands(decodeURIComponent(pollMatch[1])) });
        return;
      }

      if (request.method === 'GET' && pathname === '/api/calls') {
        sendJson(response, 200, { calls: engine.snapshot().calls });
        return;
      }

      const callMatch = pathname.match(/^\/api\/calls\/([^/]+)(?:\/(trail|audit))?$/);
      if (request.method === 'GET' && callMatch) {
        const key = decodeURIComponent(callMatch[1]);
        const call = engine.getCall(key);
        if (!call) return sendJson(response, 404, { error: 'call-not-found', key });
        if (callMatch[2] === 'trail') {
          return sendJson(response, 200, { key, events: engine.trail(key) });
        }
        if (callMatch[2] === 'audit') {
          return sendJson(response, 200, auditReport(engine, key));
        }
        return sendJson(response, 200, engine.callView(call));
      }

      // 服务席 SSE 事件流
      if (request.method === 'GET' && pathname === '/api/seat/events') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        send({ type: 'hello', ts: Date.now() });
        engine.on('event', send);
        const keepalive = setInterval(() => response.write(': keepalive\n\n'), 15000);
        request.on('close', () => {
          clearInterval(keepalive);
          engine.off('event', send);
        });
        return;
      }

      // 呼叫操作
      const actionMatch = pathname.match(/^\/api\/calls\/([^/]+)\/(answer|hold|resume|transfer|reroute|hangup|seat-media)$/);
      if (request.method === 'POST' && actionMatch) {
        const key = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        const body = await readJson(request).catch((error) => { throw error; });
        try {
          let result;
          switch (action) {
            case 'answer':
              result = engine.answerCall(key, { seatId: body.seatId, agent: body.agent ?? 'api-seat', mode: body.mode });
              break;
            case 'hold':
              result = engine.requestHold(key, { reason: body.reason });
              break;
            case 'resume':
              result = engine.resumeHold(key);
              break;
            case 'transfer':
              result = engine.transferCall(key, body.targetEndpoint, { reason: body.reason });
              break;
            case 'reroute':
              result = engine.rerouteCall(key, body.targetEndpoint ?? null, { reason: body.reason });
              break;
            case 'hangup':
              result = engine.endCall(key, { by: body.by ?? 'seat', reason: body.reason ?? 'operator-hangup' });
              break;
            case 'seat-media':
              result = engine.injectSeatMedia(key, body);
              break;
            default:
          }
          return sendJson(response, 200, { ok: true, result });
        } catch (error) {
          const status = error.code === 'SEAT_BUSY' ? 409 : /不存在|没有|不在名册|不能|只有|缺少/.test(error.message) ? 400 : 500;
          return sendJson(response, status, { error: error.message, code: error.code ?? null, occupantCallKey: error.occupantCallKey ?? null });
        }
      }

      const offerMatch = pathname.match(/^\/api\/offers\/([^/]+)\/confirm$/);
      if (request.method === 'POST' && offerMatch) {
        const body = await readJson(request);
        try {
          const result = engine.confirmOffer(decodeURIComponent(offerMatch[1]), body.kind ?? 'accepted');
          return sendJson(response, 200, { ok: true, result });
        } catch (error) {
          return sendJson(response, 400, { error: error.message });
        }
      }

      const linkMatch = pathname.match(/^\/api\/links\/([^/]+)\/(pause|resume)$/);
      if (request.method === 'POST' && linkMatch) {
        const name = decodeURIComponent(linkMatch[1]);
        const body = await readJson(request).catch(() => ({}));
        if (linkMatch[2] === 'pause') engine.pauseLink(name, body.by ?? 'api');
        else engine.resumeLink(name, body.by ?? 'api');
        return sendJson(response, 200, { ok: true, links: engine.linkSnapshot() });
      }

      if (request.method === 'POST' && pathname === '/api/contacts/preference') {
        const body = await readJson(request);
        const pref = engine.setPreference(body);
        return sendJson(response, 200, { ok: true, preference: pref });
      }
      if (request.method === 'POST' && pathname === '/api/contacts/route') {
        const body = await readJson(request);
        const route = engine.addContactRoute(body);
        return sendJson(response, 200, { ok: true, route });
      }
      if (request.method === 'POST' && pathname === '/api/contacts/contact-change') {
        const body = await readJson(request);
        engine.changeContact(body);
        return sendJson(response, 200, { ok: true });
      }

      if (request.method === 'POST' && pathname === '/api/policy') {
        const body = await readJson(request);
        const patch = body.patch ?? body;
        const result = engine.setPolicy(patch, { effective: body.effective ?? 'now', by: body.by ?? 'api' });
        return sendJson(response, 200, { ok: true, ...result, policy: engine.state.policy, pendingPolicy: engine.state.pendingPolicy });
      }

      if (request.method === 'POST' && pathname === '/api/shifts/advance') {
        const body = await readJson(request).catch(() => ({}));
        const result = engine.advanceShift({ by: body.by ?? 'api' });
        return sendJson(response, 200, { ok: true, ...result });
      }

      sendJson(response, 404, { error: 'not-found', method: request.method, path: pathname });
    } catch (error) {
      if (!response.headersSent) sendJson(response, error.status ?? 500, { error: error.message });
      else response.end();
    }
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
