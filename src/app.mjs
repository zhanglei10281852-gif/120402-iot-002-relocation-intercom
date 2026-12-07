import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Directory } from './directory.mjs';
import { Journal } from './journal.mjs';
import { Engine } from './engine.mjs';
import { createTcpGateway } from './tcp-gateway.mjs';
import { createHttpApi } from './http-api.mjs';

/**
 * 组装整套门口呼叫服务：事件日志 + 领域引擎 + 旧门口机 TCP 网关 +
 * 便携终端/服务席 HTTP API。重启时 Journal 自动重放。
 */
export async function createService(options = {}) {
  const {
    directory = null,
    directoryPath = null,
    dataDir = null,
    tcpPort = 9100,
    httpPort = 9101,
    host = '127.0.0.1',
    sweepIntervalMs = 100,
    policy = null,
  } = options;

  const dir = directory ?? await Directory.load(directoryPath ?? new URL('../fixtures/directory.json', import.meta.url));
  const journal = dataDir
    ? new Journal(join(dataDir, 'events.log'))
    : new Journal(null);
  if (dataDir) mkdirSync(dataDir, { recursive: true });

  const engine = new Engine({ directory: dir, journal, now: () => Date.now(), policy });

  const tcp = await createTcpGateway({ engine, host, port: tcpPort });
  const http = await createHttpApi({ engine, host, port: httpPort });

  const sweepTimer = setInterval(() => {
    try { engine.sweep(); } catch (error) { console.error('[sweep]', error); }
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  engine.commit('service-started', {
    pid: process.pid,
    tcpPort: tcp.port,
    httpPort: http.port,
    journalEvents: journal.events.length,
    at: Date.now(),
  });

  return {
    engine, directory: dir, journal, tcp, http,
    tcpPort: tcp.port, httpPort: http.port,
    async close() {
      clearInterval(sweepTimer);
      await Promise.allSettled([tcp.close(), http.close()]);
    },
  };
}
