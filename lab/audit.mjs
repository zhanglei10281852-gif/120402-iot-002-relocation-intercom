#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Directory } from '../src/directory.mjs';
import { Journal } from '../src/journal.mjs';
import { Engine } from '../src/engine.mjs';
import { auditReport, renderAuditText } from '../src/audit.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
let logPath = resolve(root, 'data/events.log');
let key = null;
if (positional.length === 1) {
  if (positional[0].endsWith('.log') || existsSync(resolve(positional[0]))) logPath = resolve(positional[0]);
  else key = positional[0];
} else if (positional.length >= 2) {
  logPath = resolve(positional[0]);
  key = positional[1];
}

const directory = await Directory.load(resolve(root, 'fixtures/directory.json'));
const journal = new Journal(logPath);
const engine = new Engine({ directory, journal });

const calls = Object.values(engine.state.calls);
if (!key) {
  console.log(`事件日志 ${logPath}：${journal.events.length} 条事件，${calls.length} 通呼叫`);
  for (const call of calls) {
    console.log(`- ${call.key}  [${call.status}]  收件人=${call.recipientId ?? '?'} 接通=${call.farDialogConfirmed} 补报=${call.redeliveries.length} 事件=${engine.trail(call.key).length}`);
  }
  console.log('\n用法: node lab/audit.mjs [events.log] <callKey>');
} else {
  const report = auditReport(engine, key);
  console.log(renderAuditText(report));
}
