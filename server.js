/**
 * CPU benchmark probe for DO App Platform evaluation (2026-06-10).
 *
 * - GET /bench  → 3 runs of the standard 50M Math.sqrt loop (comparable to all
 *                 prior numbers: local 65ms, Render-class ~300ms, DO Gold 530ms,
 *                 DO c2 780ms, DO AMD ~1000ms).
 * - GET /stats  → full soak history + percentiles (bench, steal, evloop lag).
 * - Background: every second, a ~LOAD_BURST_MS busy burst (~35% duty — mimics a
 *   busy-but-not-pinned single-threaded app, the profile where steal shows
 *   honestly); every 60s one clean bench sample + /proc/stat steal delta.
 *
 * Steal is read two ways: (a) /proc/stat (container usually sees the HOST
 * node's counters on k8s — per-core lines let us track the busiest core, since
 * host-wide averages dilute across all node cores); (b) implicitly via the
 * bench distribution — a stolen core inflates benchMs (530→~1060 at 50% steal),
 * so bench p95/max over hours IS the steal story even if /proc/stat is masked.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');

const PORT = process.env.PORT || 8080;
const LOAD_BURST_MS = Number(process.env.LOAD_BURST_MS || 350);

function bench() {
  const t = process.hrtime.bigint();
  let x = 0;
  for (let i = 0; i < 50e6; i++) x += Math.sqrt(i);
  if (x === -1) console.log('impossible'); // keep `x` observable
  return Number(process.hrtime.bigint() - t) / 1e6;
}

/** Parse /proc/stat into { coreId: {total, idle, steal} } incl. aggregate 'cpu'. */
function readCpu() {
  try {
    const out = {};
    for (const line of fs.readFileSync('/proc/stat', 'utf8').split('\n')) {
      if (!/^cpu/.test(line)) continue;
      const parts = line.trim().split(/\s+/);
      const id = parts[0];
      const n = parts.slice(1).map(Number);
      out[id] = {
        total: n.reduce((a, b) => a + b, 0),
        idle: (n[3] ?? 0) + (n[4] ?? 0),
        steal: n[7] ?? 0,
      };
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();

const samples = [];
let prevCpu = readCpu();
const startedAt = new Date().toISOString();

// Duty-cycle load: a busy burst every second (~35% duty by default).
setInterval(() => {
  const end = Date.now() + LOAD_BURST_MS;
  let x = 0;
  while (Date.now() < end) {
    for (let i = 0; i < 1e5; i++) x += Math.sqrt(i);
  }
  if (x === -1) console.log('impossible');
}, 1000);

// One sample per minute: clean bench + steal delta + evloop percentiles.
setInterval(() => {
  const benchMs = Math.round(bench());
  const cpu = readCpu();
  let hostStealPct = null;
  let busiestCoreStealPct = null;
  let maxCoreStealPct = null;
  if (cpu && prevCpu) {
    const agg = cpu['cpu'];
    const prevAgg = prevCpu['cpu'];
    if (agg && prevAgg && agg.total > prevAgg.total) {
      hostStealPct = +((100 * (agg.steal - prevAgg.steal)) / (agg.total - prevAgg.total)).toFixed(2);
    }
    let busiest = null;
    for (const id of Object.keys(cpu)) {
      if (id === 'cpu' || !prevCpu[id]) continue;
      const dTotal = cpu[id].total - prevCpu[id].total;
      if (dTotal <= 0) continue;
      const dBusy = dTotal - (cpu[id].idle - prevCpu[id].idle);
      const stealPct = +((100 * (cpu[id].steal - prevCpu[id].steal)) / dTotal).toFixed(2);
      if (maxCoreStealPct == null || stealPct > maxCoreStealPct) maxCoreStealPct = stealPct;
      if (busiest == null || dBusy > busiest.dBusy) busiest = { dBusy, stealPct };
    }
    if (busiest) busiestCoreStealPct = busiest.stealPct;
  }
  prevCpu = cpu;

  const s = {
    t: new Date().toISOString(),
    benchMs,
    evloopP99Ms: +(h.percentile(99) / 1e6).toFixed(1),
    evloopMaxMs: +(h.max / 1e6).toFixed(1),
    hostStealPct,
    busiestCoreStealPct,
    maxCoreStealPct,
  };
  h.reset();
  samples.push(s);
  if (samples.length > 1560) samples.shift(); // ~26h cap
  console.log('[sample]', JSON.stringify(s));
}, 60_000);

const pct = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;

http
  .createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/bench')) {
      const runs = [bench(), bench(), bench()].map(Math.round);
      res.end(JSON.stringify({ runs, loadBurstMs: LOAD_BURST_MS }));
      return;
    }
    if (req.url.startsWith('/cpuinfo')) {
      let procModel = null;
      try {
        procModel =
          (fs.readFileSync('/proc/cpuinfo', 'utf8').match(/model name\s*:\s*(.+)/) || [])[1] || null;
      } catch {
        /* masked */
      }
      const cpus = os.cpus();
      res.end(
        JSON.stringify({
          procCpuModel: procModel,
          osCpus: cpus.length,
          osCpuModel: cpus[0]?.model ?? null,
          osCpuSpeedMHz: cpus[0]?.speed ?? null,
        }),
      );
      return;
    }
    if (req.url.startsWith('/stats')) {
      const benches = samples.map((x) => x.benchMs).sort((a, b) => a - b);
      const steals = samples
        .map((x) => x.busiestCoreStealPct)
        .filter((v) => v != null)
        .sort((a, b) => a - b);
      res.end(
        JSON.stringify(
          {
            startedAt,
            sampleCount: samples.length,
            procStatVisible: prevCpu != null,
            bench: {
              min: benches[0] ?? null,
              p50: pct(benches, 0.5),
              p95: pct(benches, 0.95),
              max: benches[benches.length - 1] ?? null,
            },
            busiestCoreSteal: {
              p50: pct(steals, 0.5),
              p95: pct(steals, 0.95),
              max: steals[steals.length - 1] ?? null,
            },
            evloopP99MaxMs: samples.length
              ? Math.max(...samples.map((x) => x.evloopP99Ms))
              : null,
            last10: samples.slice(-10),
          },
          null,
          2,
        ),
      );
      return;
    }
    res.end(JSON.stringify({ ok: true, startedAt, samples: samples.length }));
  })
  .listen(PORT, () => console.log(`bench probe listening on :${PORT}, burst=${LOAD_BURST_MS}ms/s`));
