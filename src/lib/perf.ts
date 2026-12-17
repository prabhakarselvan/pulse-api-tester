// Statistics for performance runs. Memory stays bounded however long a run
// is: counts, sums and per-second buckets are exact; percentiles come from a
// fixed-size uniform sample (reservoir sampling).

export interface PerfSample {
  /** ms since the run started */
  t: number;
  /** response time, ms */
  ms: number;
  ok: boolean;
  /** 0 = no response (network error) */
  status: number;
  name: string;
}

/** Nearest-rank percentile of an ascending-sorted array. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/** How many virtual users should be active `elapsed` ms into the run. */
export function activeUsers(users: number, rampMs: number, elapsed: number): number {
  if (rampMs <= 0 || elapsed >= rampMs) return users;
  return Math.max(1, Math.ceil((elapsed / rampMs) * users));
}

/** A fixed-size uniform random sample of a stream (Algorithm R). */
export class Reservoir {
  values: number[] = [];
  seen = 0;
  constructor(
    private cap: number,
    private rand: () => number = Math.random,
  ) {}
  add(v: number) {
    this.seen++;
    if (this.values.length < this.cap) this.values.push(v);
    else {
      const j = Math.floor(this.rand() * this.seen);
      if (j < this.cap) this.values[j] = v;
    }
  }
  sorted(): number[] {
    return [...this.values].sort((a, b) => a - b);
  }
}

export interface PerfSummary {
  total: number;
  errors: number;
  errorRate: number;
  rps: number;
  avg: number;
  min: number;
  max: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}

export interface PerfRequestRow {
  name: string;
  count: number;
  errors: number;
  avg: number;
  p95: number;
}

interface Group {
  count: number;
  errors: number;
  sum: number;
  times: Reservoir;
}

export class PerfRecorder {
  total = 0;
  errors = 0;
  private sum = 0;
  private min = Infinity;
  private max = 0;
  private times: Reservoir;
  private buckets: { count: number; errors: number; sum: number }[] = [];
  private groups = new Map<string, Group>();
  private statuses = new Map<number, number>();

  constructor(
    private cap = 50_000,
    private rand: () => number = Math.random,
  ) {
    this.times = new Reservoir(cap, rand);
  }

  add(s: PerfSample) {
    this.total++;
    this.sum += s.ms;
    this.min = Math.min(this.min, s.ms);
    this.max = Math.max(this.max, s.ms);
    this.times.add(s.ms);
    if (!s.ok) this.errors++;
    const sec = Math.max(0, Math.floor(s.t / 1000));
    while (this.buckets.length <= sec) this.buckets.push({ count: 0, errors: 0, sum: 0 });
    const b = this.buckets[sec];
    b.count++;
    b.sum += s.ms;
    if (!s.ok) b.errors++;
    let g = this.groups.get(s.name);
    if (!g) this.groups.set(s.name, (g = { count: 0, errors: 0, sum: 0, times: new Reservoir(Math.max(100, Math.floor(this.cap / 5)), this.rand) }));
    g.count++;
    g.sum += s.ms;
    if (!s.ok) g.errors++;
    g.times.add(s.ms);
    this.statuses.set(s.status, (this.statuses.get(s.status) ?? 0) + 1);
  }

  summary(elapsedMs: number): PerfSummary {
    const sorted = this.times.sorted();
    const n = this.total;
    return {
      total: n,
      errors: this.errors,
      errorRate: n ? this.errors / n : 0,
      rps: elapsedMs > 0 ? n / (elapsedMs / 1000) : 0,
      avg: n ? this.sum / n : 0,
      min: n ? this.min : 0,
      max: this.max,
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
    };
  }

  /** Per-second requests, errors and average response time, for `seconds` seconds. */
  timeline(seconds: number): { rps: number; errors: number; avg: number }[] {
    const n = Math.max(1, Math.ceil(seconds));
    return Array.from({ length: n }, (_, i) => {
      const b = this.buckets[i];
      return b ? { rps: b.count, errors: b.errors, avg: b.count ? b.sum / b.count : 0 } : { rps: 0, errors: 0, avg: 0 };
    });
  }

  /** Per-request breakdown, slowest p95 first. */
  byRequest(): PerfRequestRow[] {
    return [...this.groups.entries()]
      .map(([name, g]) => ({ name, count: g.count, errors: g.errors, avg: g.count ? g.sum / g.count : 0, p95: percentile(g.times.sorted(), 95) }))
      .sort((a, b) => b.p95 - a.p95);
  }

  /** Response codes seen, most frequent first (0 = network error). */
  statusCounts(): { status: number; count: number }[] {
    return [...this.statuses.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count);
  }
}
