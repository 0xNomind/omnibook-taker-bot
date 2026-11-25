// Structured logging: every event goes to a daily JSONL file; important ones are also printed. Secrets are redacted.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SECRET = /aex_[A-Za-z0-9_-]+/g;

export type Level = 'debug' | 'info' | 'warn' | 'error';

export class Logger {
  private readonly dir: string;
  private readonly prefix: string;
  private readonly consoleLevel: Level;
  private readonly order: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

  /** prefix separates modes (live-…, paper-…, mock-…) so test runs never mix into the live trading log */
  constructor(dir: string, consoleLevel: Level = 'info', prefix = 'bot') {
    this.dir = dir;
    this.prefix = prefix;
    this.consoleLevel = consoleLevel;
    mkdirSync(dir, { recursive: true });
  }

  private file(): string {
    return join(this.dir, `${this.prefix}-${new Date().toISOString().slice(0, 10)}.jsonl`);
  }

  log(level: Level, event: string, data: Record<string, unknown> = {}): void {
    const rec = { ts: new Date().toISOString(), level, event, ...data };
    const line = JSON.stringify(rec).replace(SECRET, 'aex_[REDACTED]');
    try {
      appendFileSync(this.file(), line + '\n');
    } catch {
      /* disk issues must never stop the bot */
    }
    if (this.order[level] >= this.order[this.consoleLevel]) {
      const brief = Object.keys(data).length ? ' ' + JSON.stringify(data).replace(SECRET, 'aex_[REDACTED]') : '';
      const out = `${rec.ts.slice(11, 19)} ${level.toUpperCase().padEnd(5)} ${event}${brief}`;
      (level === 'error' || level === 'warn' ? console.error : console.log)(out.length > 600 ? out.slice(0, 600) + '…' : out);
    }
  }

  debug(e: string, d?: Record<string, unknown>): void { this.log('debug', e, d); }
  info(e: string, d?: Record<string, unknown>): void { this.log('info', e, d); }
  warn(e: string, d?: Record<string, unknown>): void { this.log('warn', e, d); }
  error(e: string, d?: Record<string, unknown>): void { this.log('error', e, d); }
}
