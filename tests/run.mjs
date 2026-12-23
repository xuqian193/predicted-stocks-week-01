// Offline tests: MPPM math, defend/base/chase sizing, config sanity, and a
// Monte Carlo of the tournament shape. Run: node tests/run.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
process.env.RACE_COMMIT8 = 'dryrun00';
const { mppm, grossFor } = await import('../bot.mjs');
const cfg = JSON.parse(readFileSync(new URL('../race.json', import.meta.url), 'utf8'));

// MPPM(gamma=10, P=252) over five splits: steady beats dispersed, one bad
// day is the real enemy, cash scores exactly par.
assert(Math.abs(mppm([0.002, 0.002, 0.002, 0.002, 0.002]) - 0.503) < 0.01);
assert(mppm([0.005, -0.005, 0, 0, 0]) < 0);
assert(mppm([0, 0, 0, 0, 0]) === 0);
assert(mppm([-0.01, 0.001, 0.001, 0.001, 0.001]) < -0.25);
assert(mppm([0.001, 0.001, 0.001, 0.001, 0.001]) > mppm([0, 0, 0, 0, 0.0049]));

// Config: weights sum to 1, five sessions in order, flat before every close,
// Dec 24 early close respected, risk thresholds ordered around zero.
assert(Math.abs(cfg.legs.reduce((a, l) => a + l.weight, 0) - 1) < 1e-9);
assert(cfg.splits.length === 5);
for (const s of cfg.splits) {
  assert(Date.parse(s.open) < Date.parse(s.entry_from));
  assert(Date.parse(s.entry_from) < Date.parse(s.flat_from));
  assert(Date.parse(s.flat_from) < Date.parse(s.close));
}
assert(cfg.splits[1].close === '2026-12-24T18:00:00Z'); // 1pm ET early close
assert(cfg.sl_bp < 0 && cfg.trim_bp > 0 && cfg.lock_bp > cfg.trim_bp);
assert(cfg.clip_usd <= 4000);

// State machine: base first, defend only once banked, chase when behind.
assert(grossFor(0, 0, 5, cfg) > 0.5 && grossFor(0, 0, 5, cfg) <= 0.7);
assert(grossFor(2, -60, 5, cfg) > grossFor(2, 60, 5, cfg));
assert(grossFor(4, 10, 5, cfg) >= 0.65); // chase the tail into the final split
assert(Math.abs(grossFor(4, 155, 5, cfg) - 0.39) < 1e-9); // smooth defend, no cliff
assert(grossFor(4, 190, 5, cfg) === 0.15);
assert(Math.abs(grossFor(4, 149, 5, cfg) - grossFor(4, 150, 5, cfg)) < 0.1); // no 1bp cliff
assert(grossFor(1, 0, 5, cfg, '2026-12-24') >= grossFor(1, 0, 5, cfg)); // half-day boost

// Monte Carlo, path-dependent: WINDOW sigma 125bp per unit gross
// (full-day basket sigma x capture for 14:40Z entry / 20:40Z flat, no
// overnight), intraday drift 0, 2bp round-trip spread, trim/stop/lock on
// the path. MC staging (15/40 steps) is more conservative than the bot's
// 15/40 minutes, understating sigma ~10%: p95 is a floor, not a claim.
// High gross + truncation must beat disclosed-title-median 32% gross in
// the right tail (top 25 of 600+ is a tail contest).
let seed = 1234567;
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
function sim(gross, truncate, sigmaUnit = 0.0125, n = 20000) {
  // Path-dependent: 78 five-minute steps, staged entry, trim/stop/lock
  // trigger on the path (not endpoint clamp, which flatters stop rules).
  const scores = [];
  for (let i = 0; i < n; i++) {
    const rs = [];
    let banked = 0;
    for (let t = 0; t < 5; t++) {
      const g = truncate ? grossFor(t, banked, 5, cfg, t === 1 ? '2026-12-24' : '') : gross;
      const su = sigmaUnit * (t === 1 ? 0.8 : 1);
      let eq = 0, trimmed = false, expo = 1;
      const step = su * g / Math.sqrt(78) * 1e4;
      for (let k = 0; k < 78; k++) {
        const stage = truncate ? (k < 15 ? 0.55 : k < 40 ? 0.85 : 1) : 1;
        eq += stage * expo * step * gauss();
        if (truncate && (eq <= cfg.sl_bp || eq >= cfg.lock_bp)) { eq = Math.max(cfg.sl_bp, Math.min(cfg.lock_bp, eq)); break; }
        if (truncate && eq >= cfg.trim_bp && !trimmed) { trimmed = true; expo *= 0.66; }
      }
      const r = (eq - g * 2) / 1e4; // 2bp round-trip spread on gross
      rs.push(r); banked += r * 1e4;
    }
    scores.push(mppm(rs));
  }
  scores.sort((a, b) => a - b);
  return { pPos: scores.filter(s => s > 0).length / n, p95: scores[Math.floor(0.95 * n)], p99: scores[Math.floor(0.99 * n)] };
}
const field = sim(0.32, false, 0.0115); // field holds overnight: full-day sigma
const ours = sim(0.57, true);
console.log('field-median 32% gross:', field);
console.log('cedarline defend/chase:', ours);
assert(ours.p95 > field.p95, 'right tail must beat field median');
assert(ours.pPos > 0.4, 'P(MPPM>0) must stay near coin-flip or better');
console.log('tests ok');
