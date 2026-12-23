// Cedarline Defend-Chase Equities — live race runner for predicted.gg
// (Node 22+, stdlib only). Race: predicted-stocks-week-01, five NYSE sessions
// (2026-12-23, 12-24 early close, 12-28, 12-29, 12-30), scored by annualized
// MPPM(gamma=10) over the five daily splits, top 25 of 600+ paid, MPPM>0 gate.
//
// Design (see README): a concentrated NVDA/SPY/QQQ basket (idiosyncratic
// variance, not pure beta; tournament right tail beats field-median cash
// ballast), with the left tail
// truncated per split (hard equity stop), profits banked per split (trim/lock),
// flat before every close (split return locked, no overnight gap, no position
// held while infrastructure is down), and a defend/base/chase state machine
// that cuts gross once banked splits are safely ahead and raises it when behind.
// Every race order is tagged mf1.<commit8>.<n>; secrets come from the
// environment only (CT_API_KEY, RACE_COMMIT8), never from the repository.
// Usage: node bot.mjs --config race.json [--dry-run] [--once]
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const cfgPath = resolve(args.includes('--config') ? args[args.indexOf('--config') + 1] : 'race.json');
const cfgDir = dirname(cfgPath);
const DRY = args.includes('--dry-run');
const ONCE = args.includes('--once');
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
const BASE = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = process.env.RACE_COMMIT8 || '';
const IS_MAIN = !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (IS_MAIN && !DRY && (!KEY || !/^[0-9a-f]{8}$/.test(COMMIT8))) {
  console.error('need CT_API_KEY and RACE_COMMIT8 (8 hex of submitted commit)'); process.exit(2);
}
// All runner files live beside race.json, never in the caller's cwd:
// starting from another directory must not mint a fresh state (n rewind)
// or a second lock (double trading).
const statePath = join(cfgDir, cfg.state_path || 'runner-state.json');
const logPath = join(cfgDir, DRY ? 'runner.dry.log.jsonl' : (cfg.log_path || 'runner.log.jsonl'));
// State survives restarts; n only ever increases (tag counter must not rewind,
// or client_order_id values would collide with already-accepted orders).
// Importing this module (tests) must not read or write live state.
let state = { n: 0, splits: {} };
if (IS_MAIN && existsSync(statePath)) {
  try { state = JSON.parse(readFileSync(statePath, 'utf8')); }
  catch { console.error('corrupt state JSON; refusing to trade (flatten manually)'); process.exit(4); }
}
if (!state || typeof state !== 'object' || Array.isArray(state)) { console.error('corrupt state: not an object'); process.exit(4); }
if (!state.splits || typeof state.splits !== 'object' || Array.isArray(state.splits)) state.splits = {};
for (const s of Object.values(state.splits)) {
  if (s && s.pnl_bp != null && !Number.isFinite(s.pnl_bp)) s.pnl_bp = 0;
}
const save = () => {
  if (DRY || !IS_MAIN) return;
  const tmp = statePath + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  const fd = openSync(tmp, 'r'); fsyncSync(fd); closeSync(fd);
  renameSync(tmp, statePath); try { const dfd = openSync(cfgDir, 'r'); fsyncSync(dfd); closeSync(dfd); } catch {}
};
if (IS_MAIN && (!Number.isInteger(state.n) || state.n < 0)) { console.error('corrupt state: n not a non-negative integer; refusing to trade'); process.exit(4); }
if (IS_MAIN && !DRY && state.commit8 && state.commit8 !== COMMIT8) { console.error('state commit8 mismatch; refusing to trade'); process.exit(4); }
if (IS_MAIN && !DRY && !state.commit8) { state.commit8 = COMMIT8; save(); }
const log = (o) => { const line = JSON.stringify({ t: new Date().toISOString(), ...o }); console.log(line); if (IS_MAIN) appendFileSync(logPath, line + '\n'); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Venue drops keep-alive sockets (UND_ERR_SOCKET on the 2nd request) and
// rejects non-browser agents at the edge: fresh connection + curl UA per call.
async function api(method, path, body, attempt = 0) {
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, connection: 'close', 'user-agent': 'curl/8.5.0' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    // Network error on a POST is ambiguous (the order may have landed):
    // never blind-retry an order; the next tick reconciles from positions.
    if (method === 'POST') { log({ ev: 'post_network_error', path, err: String(e).slice(0, 200) }); return { status: 0, json: {} }; }
    if (attempt < 2) { await sleep(5000 * (attempt + 1)); return api(method, path, body, attempt + 1); }
    return { status: 0, json: {} };
  }
  let text;
  try { text = await res.text(); }
  catch (e) { // body read failed: outcome unknown, same rule as network error
    if (method === 'POST') { log({ ev: 'post_network_error', path, err: String(e).slice(0, 200) }); return { status: 0, json: {} }; }
    if (attempt < 2) { await sleep(5000 * (attempt + 1)); return api(method, path, body, attempt + 1); }
    return { status: 0, json: {} };
  }
  let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
  // Never re-send a POST on 429: the first attempt may have been accepted
  // under the same client_order_id. Next tick reconciles from positions.
  if (res.status === 429 && method !== 'POST' && attempt < 3) {
    const ra = Number(res.headers.get('retry-after')); const w = Math.min(60, Number.isFinite(ra) && ra > 0 ? ra : 30);
    log({ ev: 'rate_limited', wait_s: w }); await sleep(w * 1000);
    return api(method, path, body, attempt + 1);
  }
  return { status: res.status, json };
}

async function account() { const { status, json } = await api('GET', '/v1/account'); return { status, json }; }
async function positions() {
  const { status, json } = await api('GET', '/v1/positions');
  const items = json.positions || json.items || (Array.isArray(json) ? json : null);
  return { status, items };
}
// Own open race orders (bind order excluded by its mf1: nonce shape).
// known=false means "could not read": never treat unknown as none.
async function ownOpenOrders() {
  const { status, json } = await api('GET', '/v1/orders?status=open');
  const items = json.items || json.orders || (Array.isArray(json) ? json : null);
  if (status !== 200 || !Array.isArray(items)) return { known: false, count: null, ids: [] };
  const own = items.filter(o => typeof o.client_order_id === 'string' && o.client_order_id.startsWith(`mf1.${COMMIT8}.`));
  return { known: true, count: own.length, ids: own.map(o => o.id) };
}

async function order(symbol, side, notionalUsd, priceHint, exactQty) {
  // Qty-based orders (notional orders are refused more often under volume
  // caps). Sells pass exactQty = held-qty slice, so a stale price hint can
  // never oversell. Accepted counts the full chunk: the venue fills async
  // and reports filled_qty=0 on acceptance, so counting filled_qty would
  // re-sell the same shares forever; remainders are retried next tick from
  // a fresh positions read.
  const qty = exactQty ?? notionalUsd / priceHint;
  if (!(qty > 0) || !Number.isFinite(qty)) { log({ ev: 'bad_qty', symbol, side, qty: String(qty) }); return { status: 0, json: {} }; }
  // Sells floor, never round up: chunk sums must not exceed the holding.
  const places = qty >= 1 ? 4 : 6;
  const floored = side === 'sell' ? Math.floor(qty * 10 ** places) / 10 ** places : qty;
  if (!(floored > 0)) { log({ ev: 'bad_qty', symbol, side, qty: String(qty) }); return { status: 0, json: {} }; }
  const qtyStr = floored.toFixed(places);
  state.n += 1; save();
  const body = { client_order_id: `mf1.${COMMIT8 || 'dryrun00'}.${state.n}`, symbol,
    asset_class: 'stock', side, type: 'market', qty: qtyStr, time_in_force: 'gtc', extended_hours: false };
  if (DRY) { log({ ev: 'dry_order', ...body, notional: Math.round(notionalUsd) }); return { status: 202, json: {} }; }
  const { status, json } = await api('POST', '/v1/orders', body);
  log({ ev: 'order', status, ...body, resp: JSON.stringify(json).slice(0, 240) });
  // volume_cap: retry the same economic intent at half size, fresh tag number.
  if ((status === 400 || status === 422) && JSON.stringify(json).includes('volume_cap') && notionalUsd > 400) {
    await sleep(5000);
    return order(symbol, side, notionalUsd / 2, priceHint, exactQty ? exactQty / 2 : undefined);
  }
  return { status, json };
}

// GTC orders do not expire at the close: a stale unfilled order would fill
// into the next split. Cancel own open race orders before flat/exit/entry
// decisions (never the mf1: bind order, which has no dot-tag).
async function cancelOwnOpen() {
  if (DRY) return true;
  const open = await ownOpenOrders();
  if (!open.known) return false; // unknown is not none: caller must not sell blind
  if (open.count === 0) return true;
  for (const id of open.ids) {
    const { status } = await api('DELETE', `/v1/orders/${encodeURIComponent(id)}`);
    log({ ev: 'cancel_open', order_id: id, status });
    if (status < 200 || status >= 300) return false;
  }
  // Confirm the orders actually left the open list before selling again:
  // async fills mean last tick's sell may still be working.
  for (let i = 0; i < 5; i++) {
    await sleep(2000);
    const again = await ownOpenOrders();
    if (again.known && again.count === 0) return true;
  }
  log({ ev: 'cancel_unconfirmed' });
  return false;
}
const posValue = (p) => Math.abs(Number(p.market_value ?? (Number(p.qty) * Number(p.mark_price || 0))));
const grossOf = (pos) => pos.reduce((a, p) => a + posValue(p), 0);

const RISK_ORDER = ['NVDA', 'QQQ', 'SPY', 'XLP'];
const BASKET = new Set(cfg.legs.map(l => l.symbol));
// Exit guard: cancel own open orders and confirm they are gone before any
// sell. Returns false when open state is unknown or unconfirmed, in which
// case the caller skips this tick rather than double-sell into a short.
async function exitGuard() {
  if (DRY) return true;
  return cancelOwnOpen();
}
async function flatten(pos, deadlineMs = Infinity) {
  if (!await exitGuard()) { log({ ev: 'flatten_skip_open_unknown' }); return false; }
  const sorted = [...pos].filter(p => BASKET.has(p.symbol))
    .sort((a, b2) => RISK_ORDER.indexOf(a.symbol) - RISK_ORDER.indexOf(b2.symbol));
  for (const p of sorted) {
    const held = Number(p.qty);
    const val = posValue(p);
    if (held < 0 && val >= 5) { // cover shorts, chunked like sells
      const chunks = Math.max(1, Math.ceil(val / cfg.clip_usd));
      for (let i = 0; i < chunks; i++) {
        if (Date.now() > deadlineMs) { log({ ev: 'flatten_deadline' }); return false; }
        await order(p.symbol, 'buy', val / chunks, Number(p.mark_price || 1), -held / chunks);
        await sleep(3000); if (DRY) break;
      }
      continue;
    }
    if (!(held > 0) || val < 5) continue;
    const chunks = Math.max(1, Math.ceil(val / cfg.clip_usd));
    for (let i = 0; i < chunks; i++) {
      // A GTC market order sent after the close queues into the next
      // session and pollutes the next split: stop before the deadline.
      if (Date.now() > deadlineMs) { log({ ev: 'flatten_deadline' }); return false; }
      await order(p.symbol, 'sell', val / chunks, Number(p.mark_price || 1), held / chunks);
      await sleep(3000); if (DRY) break;
    }
  }
  return true;
}
async function trim(pos, frac) {
  if (!await exitGuard()) { log({ ev: 'trim_skip_open_unknown' }); return { accepted: 0, wanted: 1 }; }
  let accepted = 0, wanted = 0;
  const sorted = [...pos].filter(p => BASKET.has(p.symbol))
    .sort((a, b2) => RISK_ORDER.indexOf(a.symbol) - RISK_ORDER.indexOf(b2.symbol));
  for (const p of sorted) {
    const held = Number(p.qty);
    const val = posValue(p) * frac;
    if (!(held > 0) || val < 100) continue;
    const chunks = Math.max(1, Math.ceil(val / cfg.clip_usd));
    for (let i = 0; i < chunks; i++) {
      wanted++;
      const r = await order(p.symbol, 'sell', val / chunks, Number(p.mark_price || 1), held * frac / chunks);
      if (r.status === 200 || r.status === 202) accepted++;
      await sleep(3000); if (DRY) break;
    }
  }
  return { accepted, wanted };
}

// Defend/base/chase: gross for split idx given banked (completed) split pnl.
// Banked CE is what MPPM rewards; once safely ahead, variance only risks the
// paid place, so defend. Behind schedule with few splits left, only variance
// can reach the top-25 tail, so chase. Thresholds in race.json.
export function grossFor(idx, bankedBp, totalSplits, c = cfg, splitId = '') {
  const left = totalSplits - idx; // splits remaining including this one
  // Pace rule: target banked total ~175bp (log-MPPM ~0.88); window sigma
  // rises when behind pace, falls when ahead, floor keeps right tail alive
  // until the final split, where defend is smooth (no 1bp cliff: gross
  // interpolates 150bp->175bp). Denominator is WINDOW sigma per unit gross
  // for the NVDA-heavy basket (~125bp: full-day ~170bp x ~0.74 capture for
  // 14:40Z entry / 20:40Z flat, no overnight), so session-one gross is
  // ~0.57 with NVDA ~26% of equity: idiosyncratic variance, not pure beta.
  // Dec 24 half session: gross x1.25 within the cap.
  if (!Number.isFinite(bankedBp)) bankedBp = 0;
  let gross;
  if (left === 1 && bankedBp >= 150) {
    gross = Math.max(0.15, 0.45 - (bankedBp - 150) * 0.012);
  } else {
    const need = (175 - bankedBp) / left;
    const sigma = Math.max(38, Math.min(92, 55 + 1.1 * (need - 20)));
    gross = Math.max(0.3, Math.min(0.7, sigma / 125));
  }
  if (splitId === '2026-12-24') gross = Math.min(0.7, gross * 1.25);
  return gross;
}
export function mppm(rs, P = 252, g = 10) {
  return P / (1 - g) * Math.log(rs.reduce((a, r) => a + Math.pow(1 + r, 1 - g), 0) / rs.length);
}

function splitAt(now) {
  return cfg.splits.findIndex(s => now >= Date.parse(s.entry_from) && now < Date.parse(s.close));
}
function bankedBp() {
  return Object.values(state.splits).filter(s => s.done).reduce((a, s) => a + (s.pnl_bp || 0), 0);
}

async function tick() {
  const now = Date.now();
  const acct = DRY ? { status: 200, json: { equity: '100000' } } : await account();
  const equity = Number(acct.json.equity);
  const posR = DRY ? { status: 200, items: [] } : await positions();
  if (acct.status !== 200 || posR.status !== 200 || !Array.isArray(posR.items)
      || !Number.isFinite(equity) || equity <= 0) {
    log({ ev: 'bad_tick', acct_status: acct.status, pos_status: posR.status, equity: String(acct.json.equity).slice(0, 40) });
    return;
  }
  const pos = posR.items;
  if (pos.some(p => !Number.isFinite(Number(p.qty)) || !Number.isFinite(posValue(p)))) {
    log({ ev: 'bad_tick', why: 'nonfinite_position' }); return;
  }
  const gross = grossOf(pos.filter(p => BASKET.has(p.symbol)));
  const idx = splitAt(now);
  log({ ev: 'tick', equity, gross: Math.round(gross), split: idx >= 0 ? cfg.splits[idx].id : null, n: state.n, banked_bp: Math.round(bankedBp()) });

  // Finalize any past split that never got its flat-phase tick (bot was down
  // at flat time): with no position held, current equity is its end equity.
  if (gross <= 50) {
    for (const s of cfg.splits) {
      const st = state.splits[s.id];
      if (st && !st.done && st.start_equity && now >= Date.parse(s.flat_from)) {
        st.done = true; st.pnl_bp = (equity / st.start_equity - 1) * 1e4; st.end_equity = equity; save();
        log({ ev: 'split_done_late', split: s.id, pnl_bp: Math.round(st.pnl_bp), banked_bp: Math.round(bankedBp()) });
      }
    }
  }
  if (idx < 0) {
    // Outside every entry window: if a position somehow remains during a
    // regular session (bot was down at flat time), flatten it now rather
    // than carry overnight gap risk into the next split.
    const inSession = cfg.splits.some(s => now >= Date.parse(s.open) && now < Date.parse(s.close));
    if (inSession && gross > 50) { log({ ev: 'stray_flatten', gross: Math.round(gross) }); await flatten(pos, Date.now() + 18 * 60000); }
    return;
  }

  const split = cfg.splits[idx];
  const st = state.splits[split.id] ?? (state.splits[split.id] = { start_equity: equity, stopped: false, trimmed: false, done: false });
  if (!Number.isFinite(st.start_equity) || st.start_equity <= 0) { st.start_equity = equity; save(); }
  const pnlBp = (equity / st.start_equity - 1) * 1e4;
  const flatFrom = Date.parse(split.flat_from);

  // Flat phase: lock the split return before the close, every session.
  if (now >= flatFrom) {
    if (gross > 50) { log({ ev: 'flat', split: split.id, pnl_bp: Math.round(pnlBp) }); await flatten(pos, Date.parse(split.close) - 120000); }
    else if (!st.done) {
      st.done = true; st.pnl_bp = pnlBp; st.end_equity = equity; save();
      log({ ev: 'split_done', split: split.id, pnl_bp: Math.round(pnlBp), banked_bp: Math.round(bankedBp()) });
    }
    return;
  }
  if (st.done || st.stopped) {
    if (gross > 50) await flatten(pos, Date.parse(split.close) - 120000); // risk exit still settling
    else if (!st.done) { // risk exit settled: bank this split now
      st.done = true; st.pnl_bp = pnlBp; st.end_equity = equity; save();
      log({ ev: 'split_done', split: split.id, pnl_bp: Math.round(pnlBp), banked_bp: Math.round(bankedBp()) });
    }
    return;
  }
  // Per-split left-tail truncation and profit banking, scaled to sigma_eq
  // (not decorative absolute thresholds the basket can never reach).
  if (pnlBp <= cfg.sl_bp || pnlBp >= cfg.lock_bp) {
    log({ ev: 'risk_exit', split: split.id, pnl_bp: Math.round(pnlBp) });
    if (gross > 50) { await flatten(pos, Date.parse(split.close) - 120000); }
    st.stopped = true; save(); return;
  }
  if (pnlBp >= cfg.trim_bp && !st.trimmed && gross > equity * 0.2) {
    log({ ev: 'trim', split: split.id, pnl_bp: Math.round(pnlBp) });
    const t = await trim(pos, cfg.trim_frac);
    if (t.wanted > 0 && t.accepted >= t.wanted) { st.trimmed = true; save(); } // latch only when every leg trimmed
    return; // remainder rides; never re-buy (no churn)
  }
  if (st.trimmed) return;

  // Entry / top-up toward the state-machine gross, staged over the first
  // hour (50% / 80% / 100%) so one print cannot set the whole split.
  const targetGross = grossFor(idx, bankedBp(), cfg.splits.length, cfg, split.id);
  const minsIn = (now - Date.parse(split.entry_from)) / 60000;
  const stage = minsIn < 15 ? 0.55 : minsIn < 40 ? 0.85 : 1.0;
  const cash = Number(acct.json.cash);
  let target = equity * targetGross * stage;
  if (Number.isFinite(cash)) target = Math.min(target, gross + Math.max(0, cash) * 0.98);
  if (gross > equity * targetGross * 1.18 && gross > 1000) {
    log({ ev: 'over_gross_trim', gross: Math.round(gross), target_gross: targetGross });
    await trim(pos, 1 - (equity * targetGross) / gross); return;
  }
  if (gross >= target * 0.92) return;
  if (!DRY) {
    const open = await ownOpenOrders();
    if (!open.known) { log({ ev: 'entry_skip_unknown_open' }); return; } // fail closed: never double-buy blind
    if (open.count > 0) { log({ ev: 'entry_skip_open', count: open.count }); await cancelOwnOpen(); return; }
  }
  log({ ev: 'entry', split: split.id, target_gross: targetGross, stage, gross: Math.round(gross), target: Math.round(target) });
  // Interleaved clips: one clip per leg per round, so a mid-entry death
  // leaves a scaled basket, not a single-leg position.
  const needs = cfg.legs.map(leg => {
    const legPos = pos.find(p => p.symbol === leg.symbol);
    return { leg, need: target * leg.weight - (legPos ? posValue(legPos) : 0),
             hint: Number(legPos?.mark_price) > 0 ? Number(legPos.mark_price) : leg.price_hint };
  });
  let rounds = 0;
  while (needs.some(x => x.need > 300) && rounds++ < 40) {
    if (Date.now() >= flatFrom - 5 * 60000) { log({ ev: 'entry_abort_near_flat' }); break; }
    for (const x of needs) {
      if (x.need <= 300) continue;
      const clip = Math.min(x.need, cfg.clip_usd);
      const r = await order(x.leg.symbol, 'buy', clip, x.hint);
      if (r.status === 200 || r.status === 202) x.need -= clip;
      else { log({ ev: 'entry_rejected', symbol: x.leg.symbol, status: r.status }); x.need = 0; } // stop this leg this tick; next tick retries from positions
      await sleep(3000);
      if (DRY) x.need = 0;
    }
  }
}

if (IS_MAIN) {
  if (!DRY) {
    const lockPath = join(cfgDir, 'runner.lock');
    if (existsSync(lockPath)) {
      const pid = Number(readFileSync(lockPath, 'utf8'));
      // Pid reuse must not fake a live runner: require the cmdline to match.
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = pid !== process.pid && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('bot.mjs');
      } catch {}
      if (alive) { console.error(`another runner alive pid=${pid}; exiting`); process.exit(3); }
    }
    writeFileSync(lockPath, String(process.pid));
  }
  log({ ev: 'start', race: cfg.slug, dry: DRY });
  do {
    try { await tick(); } catch (e) { log({ ev: 'error', err: String(e).slice(0, 300) }); }
    if (!ONCE) await sleep(cfg.poll_s * 1000);
  } while (!ONCE);
}
