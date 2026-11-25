// Adaptive scan grid over (length, side, moneyness). Mispricings come from specific makers' sheets and persist for a
// while, so cells that recently looked good are rechecked sooner; every cell is still revisited as it gets stale.

export interface Cell {
  key: string;
  lengthS: number;
  up: boolean;
  /** moneyness in standard deviations of the move over the contract's length; > 0 means in the money */
  m: number;
  lastAt: number;
  /** last observed qCons - best ask (null: no quote) */
  lastEdge: number | null;
  /** decaying count of recent hits (edge above threshold) */
  heat: number;
  scans: number;
  hits: number;
}

export class Scanner {
  readonly cells: Cell[] = [];
  private readonly minEdge: number;

  constructor(lengthsS: number[], moneyness: number[], sides: ('up' | 'down')[], minEdge: number) {
    this.minEdge = minEdge;
    for (const L of lengthsS) {
      for (const s of sides) {
        for (const m of moneyness) {
          this.cells.push({ key: `${L}|${s}|${m}`, lengthS: L, up: s === 'up', m, lastAt: 0, lastEdge: null, heat: 0, scans: 0, hits: 0 });
        }
      }
    }
  }

  private priority(c: Cell, now: number): number {
    if (c.lastAt === 0) return Number.MAX_SAFE_INTEGER - Math.random(); // never scanned: first
    const staleS = (now - c.lastAt) / 1000;
    // interest: 0 when the edge is far below threshold or there is no quote; grows as it nears / passes threshold
    const e = c.lastEdge;
    const near = e === null ? 0 : Math.max(0, 1 + (e - this.minEdge) / 0.05);
    return staleS * (1 + 3 * near + 4 * c.heat) * (0.9 + 0.2 * Math.random());
  }

  pick(n: number, now: number, busy: Set<string>): Cell[] {
    return this.cells
      .filter((c) => !busy.has(c.key))
      .map((c) => [this.priority(c, now), c] as const)
      .sort((a, b) => b[0] - a[0])
      .slice(0, n)
      .map(([, c]) => c);
  }

  record(c: Cell, edge: number | null, now: number): void {
    c.lastAt = now;
    c.lastEdge = edge;
    c.scans++;
    if (edge !== null && edge >= this.minEdge) {
      c.hits++;
      c.heat = Math.min(5, c.heat + 1);
    } else {
      c.heat *= 0.8;
    }
  }

  top(k: number): { key: string; lastEdge: number | null; hits: number; scans: number }[] {
    return [...this.cells]
      .filter((c) => c.lastEdge !== null)
      .sort((a, b) => (b.lastEdge ?? -9) - (a.lastEdge ?? -9))
      .slice(0, k)
      .map((c) => ({ key: c.key, lastEdge: c.lastEdge === null ? null : Number(c.lastEdge.toFixed(4)), hits: c.hits, scans: c.scans }));
  }
}
