// Persistent bot state (per mode, so mock/paper runs never touch live state) and an append-only trade journal.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RfqRequest } from './exchange/types.ts';
import type { BankrollState } from './risk/bankroll.ts';

export interface OurFill {
  fillId: string;
  rfqId: string;
  clientRfqId: string | null;
  contractId: string;
  up: boolean;
  strike: string;
  T: number;
  lengthS: number;
  price: number; // ticks
  size: number;
  costMicro: number;
  q: number;
  qCons: number;
  edge: number;
  sigma: number;
  S: number;
  filledAt: number;
}

export interface Stats {
  orders: number;
  fills: number;
  contracts: number;
  costMicro: number;
  expectedPnlMicro: number; // sum over fills of (qCons - price) * size, a conservative expectation
  settled: number;
  wins: number;
  losses: number;
  voids: number;
  payoutMicro: number;
  settledCostMicro: number;
}

export interface Pending {
  req: RfqRequest;
  at: number;
  up: boolean;
  T: number;
  costMicro: number;
  q: number;
  qCons: number;
  edge: number;
  sigma: number;
  S: number;
  lengthS: number;
}

export interface PersistedState {
  version: 1;
  bankroll: BankrollState;
  open: Record<string, OurFill>;
  settled: string[];
  pending: Record<string, Pending>;
  stats: Stats;
}

export const emptyStats = (): Stats => ({
  orders: 0, fills: 0, contracts: 0, costMicro: 0, expectedPnlMicro: 0,
  settled: 0, wins: 0, losses: 0, voids: 0, payoutMicro: 0, settledCostMicro: 0,
});

export class StateStore {
  private readonly file: string;
  private readonly journal: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: PersistedState | null = null;

  constructor(dir: string, mode: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${mode}-state.json`);
    this.journal = join(dir, `${mode}-trades.jsonl`);
  }

  load(): PersistedState {
    if (existsSync(this.file)) {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as PersistedState;
      if (s.version === 1) return { ...s, stats: { ...emptyStats(), ...s.stats } };
    }
    return { version: 1, bankroll: { peakEquityMicro: 0, halted: null, calib: [] }, open: {}, settled: [], pending: {}, stats: emptyStats() };
  }

  /** Debounced atomic save (write temp file, then rename). */
  save(s: PersistedState, now = false): void {
    this.latest = s;
    if (now) { this.flush(); return; }
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 500);
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.latest) return;
    if (this.latest.settled.length > 5000) this.latest.settled = this.latest.settled.slice(-5000);
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.latest, null, 1));
    renameSync(tmp, this.file);
  }

  record(kind: string, data: Record<string, unknown>): void {
    appendFileSync(this.journal, JSON.stringify({ ts: new Date().toISOString(), kind, ...data }) + '\n');
  }
}
