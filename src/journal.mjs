import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 只追加的事件日志（JSONL）。服务重启后逐条重放即可恢复全部业务状态，
 * 也可供 `lab/audit.mjs` 离线核对一次呼叫的实际走向。
 */
export class Journal {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.events = [];
    if (filePath) {
      mkdirSync(dirname(filePath), { recursive: true });
      if (existsSync(filePath)) {
        for (const line of readFileSync(filePath, 'utf8').split('\n')) {
          const trimmed = line.trim();
          if (trimmed) this.events.push(JSON.parse(trimmed));
        }
      }
    }
  }

  append(type, data, ts = Date.now()) {
    const event = { seq: this.events.length + 1, ts, type, data };
    this.events.push(event);
    if (this.filePath) {
      appendFileSync(this.filePath, JSON.stringify(event) + '\n', 'utf8');
    }
    return event;
  }

  static readFile(filePath) {
    if (!existsSync(filePath)) return [];
    return readFileSync(filePath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
}
