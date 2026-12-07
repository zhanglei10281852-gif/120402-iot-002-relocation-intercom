#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createService } from './src/app.mjs';

const root = dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[`INTERCOM_${name.toUpperCase().replace(/-/g, '_')}`] ?? fallback;
}

const host = arg('host', '127.0.0.1');
const tcpPort = Number(arg('tcp-port', '9100'));
const httpPort = Number(arg('http-port', '9101'));
const dataDir = resolve(root, arg('data-dir', 'data'));
const directoryPath = resolve(root, arg('directory', 'fixtures/directory.json'));

const service = await createService({ host, tcpPort, httpPort, dataDir, directoryPath });

console.log('临迁门口呼叫服务已启动');
console.log(`  旧门口机 TCP  : ${host}:${service.tcpPort}  （lab/feed.mjs <端口> fixtures/legacy-call.json）`);
console.log(`  便携终端 HTTP : http://${host}:${service.httpPort}/api/portable/events`);
console.log(`  服务席控制台  : http://${host}:${service.httpPort}/`);
console.log(`  事件日志      : ${dataDir}/events.log`);
console.log('  名册          : ' + directoryPath);

const shutdown = async (signal) => {
  console.log(`\n收到 ${signal}，正在关闭…`);
  await service.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
