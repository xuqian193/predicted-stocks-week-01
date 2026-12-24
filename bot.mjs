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
  if (s && typeof s === 'object') {
    if (s.pnl_bp != null && !Number.isFinite(s.pnl_bp)) s.pnl_bp = 0;
    // Strict booleans: a corrupted "false" string is truthy and must not
    // read as done/stopped/trimmed.
    const asBool = (v) => v === true || v === 1 || v === 'true';
    s.done = asBool(s.done); s.stopped = asBool(s.stopped); s.trimmed = asBool(s.trimmed);
    s.trim_legs = Array.isArray(s.trim_legs) ? s.trim_legs.filter(x => typeof x === 'string') : [];
    if (!Number.isFinite(s.entry_started_at) || s.entry_started_at > Date.now()) delete s.entry_started_at;
  }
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
// Match ANY mf1.<8hex>. tag, not just the current commit8: after a resubmit
// switches commit8, a still-open GTC order carrying the old tag is just as
// able to fill into a later split or double-sell, so it must stay visible
// to the cancel/entry guards.
// known=false means "could not read": never treat unknown as none.
async function ownOpenOrders() {
  const { status, json } = await api('GET', '/v1/orders?status=open');
  const items = json.items || json.orders || (Array.isArray(json) ? json : null);
  if (status !== 200 || !Array.isArray(items)) return { known: false, count: null, ids: [] };
  // Malformed items (null, non-object) or an own order with no id to cancel
  // mean the open state is not really known: fail closed, never sell blind.
  if (items.some(o => !o || typeof o !== 'object')) return { known: false, count: null, ids: [] };
  const own = items.filter(o => typeof o.client_order_id === 'string' && /^mf1\.[0-9a-f]{8}\./.test(o.client_order_id));
  if (own.some(o => o.id == null || o.id === '')) return { known: false, count: null, ids: [] };
  return { known: true, count: own.length, ids: own.map(o => o.id), tags: own.map(o => o.client_order_id) };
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
    const half = await order(symbol, side, notionalUsd / 2, priceHint, exactQty ? exactQty / 2 : undefined);
    return { ...half, frac: 0.5 * (half.frac ?? 1) }; // accepted fraction of intent
  }
  return { status, json, frac: 1 };
}

// GTC orders do not expire at the close: a stale unfilled order would fill
// into the next split. Cancel own open race orders before flat/exit/entry
// decisions (never the mf1: bind order, which has no dot-tag).
async function cancelOwnOpen(deadlineMs = Infinity) {
  if (DRY) return true;
  const open = await ownOpenOrders();
  if (!open.known) return false; // unknown is not none: caller must not sell blind
  if (open.count === 0) return true;
  // The open read itself can burn minutes (429 backoff): if the deadline
  // passed meanwhile, leave working sells alone rather than cancelling
  // them with no time to send a replacement.
  if (Date.now() > deadlineMs - 15000) { log({ ev: 'cancel_skip_deadline' }); return false; }
  for (const id of open.ids) {
    if (Date.now() > deadlineMs - 15000) { log({ ev: 'cancel_skip_deadline' }); return false; }
    const { status } = await api('DELETE', `/v1/orders/${encodeURIComponent(id)}`);
    log({ ev: 'cancel_open', order_id: id, status });
    // 404 = already gone (filled between list and delete): the confirm
    // loop below is the final arbiter, not this status.
    if (status !== 404 && (status < 200 || status >= 300)) return false;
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
// market_value can arrive as ""/0 on a real holding: fall back to qty*mark
// rather than valuing the position at zero (which would settle/mint over it).
const posValue = (p) => {
  const mv = Number(p.market_value);
  if (Number.isFinite(mv) && mv !== 0) return Math.abs(mv);
  return Math.abs(Number(p.qty) * Number(p.mark_price || 0));
};
const grossOf = (pos) => pos.reduce((a, p) => a + posValue(p), 0);
// Aggregate lots per symbol: many sub-$5 dust lots must still flatten as one
// position instead of each being skipped forever.
function aggregateBasket(pos) {
  const by = new Map();
  for (const p of pos) {
    if (!BASKET.has(p.symbol)) continue;
    const key = p.symbol + (Number(p.qty) < 0 ? ':short' : ':long');
    const cur = by.get(key) || { symbol: p.symbol, qty: 0, value: 0 };
    cur.qty += Number(p.qty); cur.value += Math.sign(Number(p.qty)) * posValue(p);
    by.set(key, cur);
  }
  return [...by.values()]
    .map(a => ({ symbol: a.symbol, qty: a.qty, market_value: Math.abs(a.value),
      mark_price: a.qty !== 0 ? a.value / Math.abs(a.qty) : 1 }))
    .sort((a, b2) => RISK_ORDER.indexOf(a.symbol) - RISK_ORDER.indexOf(b2.symbol));
}
// Re-read positions after the exit guard: a working sell cancelled by the
// guard may have (partly) filled during the cancel, and selling the tick's
// stale snapshot on top of that fill oversells into a short. Null = unknown.
async function freshPos(pos) {
  if (DRY) return pos;
  const r = await positions();
  if (r.status !== 200 || !Array.isArray(r.items)) return null;
  if (r.items.some(p => !p || !Number.isFinite(Number(p.qty)) || !Number.isFinite(posValue(p)))) return null;
  return r.items;
}

const RISK_ORDER = ['NVDA', 'QQQ', 'SPY', 'XLP'];
const BASKET = new Set(cfg.legs.map(l => l.symbol));
// Exit guard: cancel own open orders and confirm they are gone before any
// sell. Returns false when open state is unknown or unconfirmed, in which
// case the caller skips this tick rather than double-sell into a short.
async function exitGuard(deadlineMs = Infinity) {
  if (DRY) return true;
  return cancelOwnOpen(deadlineMs);
}
async function flatten(pos, deadlineMs = Infinity) {
  // Deadline first: past it we cannot send a replacement order, so do not
  // cancel a working sell that might still fill before the close.
  if (Date.now() > deadlineMs) { log({ ev: 'flatten_deadline' }); return false; }
  if (!await exitGuard(deadlineMs)) { log({ ev: 'flatten_skip_open_unknown' }); return false; }
  const fresh = await freshPos(pos);
  if (!fresh) { log({ ev: 'flatten_skip_fresh_unknown' }); return false; }
  const sorted = aggregateBasket(fresh);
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
async function trim(pos, frac, deadlineMs = Infinity, skipLegs = new Set()) {
  if (Date.now() > deadlineMs) { log({ ev: 'trim_deadline' }); return { accepted: 0, wanted: 1, doneLegs: [] }; }
  if (!await exitGuard(deadlineMs)) { log({ ev: 'trim_skip_open_unknown' }); return { accepted: 0, wanted: 1, doneLegs: [] }; }
  const fresh = await freshPos(pos);
  if (!fresh) { log({ ev: 'trim_skip_fresh_unknown' }); return { accepted: 0, wanted: 1, doneLegs: [] }; }
  // Plan first so `wanted` is the full job: a deadline abort mid-trim must
  // not read as "all wanted accepted" and latch trimmed on a partial trim.
  const jobs = [];
  for (const p of aggregateBasket(fresh)) {
    const held = Number(p.qty);
    const val = posValue(p) * frac;
    if (!(held > 0) || val < 100 || skipLegs.has(p.symbol)) continue;
    jobs.push({ p, held, val, chunks: Math.max(1, Math.ceil(val / cfg.clip_usd)) });
  }
  const wanted = jobs.reduce((a, j) => a + j.chunks, 0);
  let accepted = 0;
  const doneLegs = [];
  for (const j of jobs) {
    let legAccepted = 0;
    for (let i = 0; i < j.chunks; i++) {
      if (Date.now() > deadlineMs) { log({ ev: 'trim_deadline' }); return { accepted, wanted, doneLegs }; }
      const r = await order(j.p.symbol, 'sell', j.val / j.chunks, Number(j.p.mark_price || 1), j.held * frac / j.chunks);
      if (r.status === 200 || r.status === 202) { accepted += r.frac ?? 1; legAccepted += r.frac ?? 1; }
      await sleep(3000); if (DRY) break;
    }
    if (legAccepted >= j.chunks - 1e-9) doneLegs.push(j.p.symbol);
  }
  return { accepted, wanted, doneLegs };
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
  // Only this race's configured splits count: a stray/foreign record in
  // state must not move the defend/chase sizing.
  return cfg.splits.reduce((a, s) => {
    const st = state.splits[s.id];
    return a + (st && st.done === true && Number.isFinite(st.pnl_bp) ? st.pnl_bp : 0);
  }, 0);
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
  if (pos.some(p => !p || typeof p !== 'object' || !Number.isFinite(Number(p.qty))
      || !Number.isFinite(posValue(p)) || (Number(p.qty) !== 0 && posValue(p) <= 0))) {
    delete state.flat_confirmed; delete state.flat_confirmed_at; try { save(); } catch {}
    log({ ev: 'bad_tick', why: 'nonfinite_position' }); return;
  }
  const aggAll = aggregateBasket(pos);
  const gross = aggAll.reduce((a, p) => a + posValue(p), 0);
  const nonBasket = grossOf(pos.filter(p => !BASKET.has(p.symbol)));
  // Equity/cash/positions consistency: equity - cash is the signed position
  // value. A transient empty/partial positions read (gross ~0 while cash is
  // far below equity) must not trigger top-up buys on top of the real book,
  // settle a split, or mint over it. Tolerance covers fees/dust only.
  const cashRaw = acct.json.cash;
  const cashNow = (typeof cashRaw === 'number' || (typeof cashRaw === 'string' && cashRaw !== '')) ? Number(cashRaw) : NaN;
  let positionsSuspect = false;
  if (Number.isFinite(cashNow)) {
    const signed = pos.reduce((a, p) => a + Math.sign(Number(p.qty)) * posValue(p), 0);
    if (Math.abs((equity - cashNow) - signed) > Math.max(1000, equity * 0.02)) {
      positionsSuspect = true;
      log({ ev: 'positions_suspect', equity, cash: cashNow, signed: Math.round(signed), gross: Math.round(gross) });
      // With no visible book, suspect reads must not settle/mint/buy. With
      // a visible book, risk exits still run (cash settlement semantics
      // must never block a stop/flatten); only entry is blocked below.
      if (gross <= 50) {
        delete state.flat_confirmed; delete state.flat_confirmed_at; try { save(); } catch {}
        return;
      }
    }
  }
  const idx = splitAt(now);
  log({ ev: 'tick', equity, gross: Math.round(gross), split: idx >= 0 ? cfg.splits[idx].id : null, n: state.n, banked_bp: Math.round(bankedBp()) });

  // Current-split record and unsettled-prior detection, needed before the
  // settle loop: a not-done current record beside an unsettled prior was
  // minted by adopting the overnight book (a legit current record can only
  // exist after the prior settled on an earlier gross<=50 tick). Discard it
  // -- but preserve a stopped/trimmed latch as a tombstone, so a split that
  // already de-risked never re-opens its full risk budget after recovery.
  // A done record already banked: keep it, chain-settle the prior at its
  // start. A prior key present with a corrupted (null/non-object) value is
  // still an unsettled prior, not "no record".
  const split = idx >= 0 ? cfg.splits[idx] : null;
  const priorUnsettled = split ? cfg.splits.some(s => s.id !== split.id
    && now >= Date.parse(s.flat_from)
    && Object.hasOwn(state.splits, s.id)
    && !(state.splits[s.id] && state.splits[s.id].done === true)) : false;
  const curRaw = split ? state.splits[split.id] : undefined;
  let cur = (curRaw && typeof curRaw === 'object' && !Array.isArray(curRaw)) ? curRaw : undefined;
  const validStart = (v) => (typeof v === 'number' || typeof v === 'string') && Number.isFinite(Number(v)) && Number(v) > 0;
  // Repair a corrupted current start from the previous split's end equity
  // (segments telescope) instead of silently rebaselining the stop to now.
  if (cur && !validStart(cur.start_equity)) {
    let factor = 1;
    for (let j = idx - 1; j >= 0; j--) {
      const prev = state.splits[cfg.splits[j].id];
      if (prev && validStart(prev.end_equity)) {
        cur.start_equity = Number(prev.end_equity) * factor; save();
        log({ ev: 'start_equity_repaired', split: split.id, start_equity: cur.start_equity });
        break;
      }
      if (prev && prev.done === true && Number.isFinite(prev.pnl_bp)) factor *= 1 + prev.pnl_bp / 1e4;
    }
  }
  const curInvalidStart = !!cur && !validStart(cur.start_equity);
  const discardContaminated = () => {
    if (!cur || cur.done === true) return;
    if (cur.stopped === true || cur.trimmed === true) {
      cur = state.splits[split.id] = {
        start_equity: validStart(cur.start_equity) ? Number(cur.start_equity) : equity,
        stopped: cur.stopped === true, trimmed: cur.trimmed === true, done: false, recovered: true,
      };
    } else {
      delete state.splits[split.id]; cur = undefined;
    }
    save();
  };
  if (split && priorUnsettled && gross <= 50) discardContaminated();
  // Recovery flat confirmation: after a guard/stray flatten, or with a prior
  // still unsettled, require two consecutive gross<=50 ticks before settling
  // and minting -- one transient empty positions read must not settle the
  // prior and buy a second book on top of the still-held overnight one.
  if (split && !cur && gross <= 50 && (priorUnsettled || state.flat_pending === split.id)) {
    const confirmedAt = Number(state.flat_confirmed_at);
    if (state.flat_confirmed === split.id && Number.isFinite(confirmedAt)
        && now - confirmedAt >= 0 && now - confirmedAt <= 900000) {
      delete state.flat_pending; delete state.flat_confirmed; delete state.flat_confirmed_at; save();
    } else {
      // Stale confirmation (crash/downtime between the two ticks) does not
      // count as consecutive: restart the confirmation clock.
      state.flat_confirmed = split.id; state.flat_confirmed_at = now; save();
      log({ ev: 'flat_confirm_wait', split: split.id });
      return;
    }
  }

  // Finalize any past split that never got its flat-phase tick (bot was down
  // at flat time): with no position held, current equity is its end equity --
  // UNLESS a later split already recorded a start_equity. Then that start
  // is this split's end: settling at today's equity would count the later
  // split's move in both splits' pnl_bp (banked double count). A record
  // with no usable start_equity settles at 0bp rather than blocking every
  // later split forever behind the overnight guard below. In the stray
  // window (session open, entry not yet) defer settling: the entry-window
  // flat confirmation must see the book flat first, or a transient empty
  // read settles the prior at the wrong equity.
  const inStray = idx < 0 && cfg.splits.some(s => now >= Date.parse(s.open) && now < Date.parse(s.close));
  // Settle gate: never bank a split while an own GTC order is still working
  // -- its late fill would land in no split's pnl. Cancel and defer a tick;
  // a fill landing meanwhile is owned by the guard/orphan path next tick.
  const settleCandidate = gross <= 50 && !inStray && (cfg.splits.some(s =>
      Object.hasOwn(state.splits, s.id) && now >= Date.parse(s.flat_from)
      && !(state.splits[s.id] && state.splits[s.id].done === true))
    || (split && cur && cur.stopped === true && cur.done !== true));
  if (settleCandidate && !DRY) {
    const open = await ownOpenOrders();
    if (!open.known) { log({ ev: 'settle_defer_unknown_open' }); return; }
    if (open.count > 0) {
      log({ ev: 'settle_defer_open', count: open.count });
      if (split) { state.flat_pending = split.id; delete state.flat_confirmed; delete state.flat_confirmed_at; save(); }
      await cancelOwnOpen(split ? Date.parse(split.close) - 120000 : Infinity);
      return;
    }
  }
  if (gross <= 50 && !inStray) {
    for (let i = 0; i < cfg.splits.length; i++) {
      const s = cfg.splits[i];
      if (!Object.hasOwn(state.splits, s.id) || now < Date.parse(s.flat_from)) continue;
      let pst = state.splits[s.id];
      if (pst && pst.done === true) continue;
      if (!pst || typeof pst !== 'object' || Array.isArray(pst)) pst = state.splits[s.id] = {};
      let end = equity;
      let divisor = 1;
      for (let j = i + 1; j < cfg.splits.length; j++) {
        const later = state.splits[cfg.splits[j].id];
        if (later && validStart(later.start_equity)) { end = Number(later.start_equity) / divisor; break; }
        // Done intermediate with unusable start: its pnl is already banked,
        // so divide it back out instead of counting it in this segment too.
        if (later && later.done === true && Number.isFinite(later.pnl_bp)) divisor *= 1 + later.pnl_bp / 1e4;
      }
      const startOk = validStart(pst.start_equity);
      pst.done = true; pst.pnl_bp = startOk ? (end / Number(pst.start_equity) - 1) * 1e4 : 0; pst.end_equity = end; save();
      log({ ev: 'split_done_late', split: s.id, pnl_bp: Math.round(pst.pnl_bp), banked_bp: Math.round(bankedBp()) });
    }
  }
  if (idx < 0) {
    // Outside every entry window: if a position somehow remains during a
    // regular session (bot was down at flat time), flatten it now rather
    // than carry overnight gap risk into the next split. This stray window
    // is only open->entry_from (10 min); the in-split guard below is the
    // backstop when a restart/network hole covers those 10 minutes.
    const session = cfg.splits.find(s => now >= Date.parse(s.open) && now < Date.parse(s.close));
    if (session && gross > 50) {
      log({ ev: 'stray_flatten', gross: Math.round(gross) });
      state.flat_pending = session.id; delete state.flat_confirmed; delete state.flat_confirmed_at; save();
      await flatten(pos, Math.min(Date.now() + 18 * 60000, Date.parse(session.close) - 120000));
    }
    return;
  }

  // Overnight/orphan guard: a position held while an earlier split is still
  // unsettled, while this split has no record yet, or under a record whose
  // start_equity is unusable (and unrepairable from the prior end), cannot
  // be this split's legit entry -- order() saves state (record included)
  // before any buy is sent, so a legit position always has its record. It
  // is an overnight carry (missed flat and/or missed stray window), a
  // delayed GTC fill, or state/positions disagreement after a restart.
  // Flatten it first and mint NO start_equity until flat is confirmed on
  // two consecutive ticks (then the old split settles at post-flatten
  // equity and this split starts from the same equity: no top-up of the
  // old book, no banked double count). The contaminated record is
  // discarded only after the flatten attempt, latch preserved as above.
  // flatten() cancels own open orders (any tag), confirms them gone, then
  // re-reads positions before selling, so a fill during the cancel is not
  // sold twice; if open/fresh state is unknown it sells nothing and the
  // guard retries next tick.
  if (gross > 50 && (priorUnsettled || !cur || curInvalidStart || (cur.recovered && cur.trimmed && !cur.stopped))) {
    log({ ev: priorUnsettled ? 'prior_unsettled_flatten' : 'orphan_flatten', split: split.id, gross: Math.round(gross) });
    state.flat_pending = split.id; delete state.flat_confirmed; delete state.flat_confirmed_at; save();
    await flatten(pos, Date.parse(split.close) - 120000);
    if (priorUnsettled || curInvalidStart) discardContaminated();
    return; // fills are async: never act again on this pre-flatten snapshot
  }
  if (!cur) {
    // Mint only from a clean slate: no non-basket book we cannot manage,
    // and no own open order that could fill after the mint and be adopted
    // as this split's legit position. Cancel-and-wait a tick instead; a
    // fill landing meanwhile is caught by the orphan guard next tick.
    if (nonBasket > 50) { log({ ev: 'non_basket_block_mint', split: split.id, non_basket: Math.round(nonBasket) }); return; }
    if (!DRY) {
      const open = await ownOpenOrders();
      if (!open.known) { log({ ev: 'mint_skip_unknown_open', split: split.id }); return; }
      if (open.count > 0) {
        log({ ev: 'mint_skip_open', split: split.id, count: open.count });
        await cancelOwnOpen(Date.parse(split.close) - 120000); return;
      }
    }
    cur = state.splits[split.id] = { start_equity: equity, stopped: false, trimmed: false, done: false, created_at: now };
    save(); // mint is durable immediately: live and restarted behavior agree
  }
  const st = cur;
  if (!validStart(st.start_equity)) { st.start_equity = equity; save(); log({ ev: 'start_equity_reset_flat', split: split.id }); }
  st.start_equity = Number(st.start_equity);
  const pnlBp = (equity / st.start_equity - 1) * 1e4;
  const flatFrom = Date.parse(split.flat_from);
  // A short basket book is never a legit state for this long-only basket
  // (oversell residue): cover it before any hold/trim logic can ride it.
  const shortGross = aggregateBasket(pos).filter(p => Number(p.qty) < 0).reduce((a, p) => a + posValue(p), 0);
  if (shortGross > 50) {
    log({ ev: 'short_flatten', split: split.id, short_gross: Math.round(shortGross) });
    await flatten(pos, Date.parse(split.close) - 120000);
    return;
  }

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
    const t = await trim(pos, cfg.trim_frac, Date.parse(split.close) - 120000, new Set(st.trim_legs || []));
    st.trim_legs = [...new Set([...(st.trim_legs || []), ...t.doneLegs])];
    if (t.wanted > 0 && t.accepted >= t.wanted - 1e-9) { st.trimmed = true; }
    save(); // latch only when every leg fully trimmed; done legs never re-trim
    return; // remainder rides; never re-buy (no churn)
  }
  if (st.trimmed) return;

  // Entry / top-up toward the state-machine gross, staged over the first
  // hour (50% / 80% / 100%) so one print cannot set the whole split.
  if (nonBasket > 50) { log({ ev: 'non_basket_block_entry', split: split.id, non_basket: Math.round(nonBasket) }); return; }
  const targetGross = grossFor(idx, bankedBp(), cfg.splits.length, cfg, split.id);
  const minsIn = (now - Date.parse(split.entry_from)) / 60000;
  // Stage by record age as well as clock: a late recovery/late start must
  // not jump straight to full gross on its first entry tick.
  const ageMins = Number.isFinite(st.entry_started_at) ? (now - st.entry_started_at) / 60000 : 0;
  const stageMins = Math.min(minsIn, ageMins);
  const stage = stageMins < 15 ? 0.55 : stageMins < 40 ? 0.85 : 1.0;
  const cash = cashNow; // null/"" cash is unknown, not zero
  let target = equity * targetGross * stage;
  if (Number.isFinite(cash)) target = Math.min(target, gross + Math.max(0, cash) * 0.98);
  if (gross > equity * targetGross * 1.18 && gross > 1000) {
    log({ ev: 'over_gross_trim', gross: Math.round(gross), target_gross: targetGross });
    await trim(pos, 1 - (equity * targetGross) / gross, Date.parse(split.close) - 120000); return;
  }
  if (gross >= target * 0.92) return;
  if (positionsSuspect) { log({ ev: 'entry_block_suspect', split: split.id }); return; }
  if (!DRY) {
    const open = await ownOpenOrders();
    if (!open.known) { log({ ev: 'entry_skip_unknown_open' }); return; } // fail closed: never double-buy blind
    if (open.count > 0) {
      let stale = (open.tags || []).some(t => !t.startsWith(`mf1.${COMMIT8}.`));
      if (!stale) {
        // Own entry clips still working: wait for fills, never cancel/delete
        // under them -- unless they have hung >30min, then treat as stale.
        if (!Number.isFinite(state.entry_open_since)) { state.entry_open_since = now; save(); }
        if (now - state.entry_open_since <= 30 * 60000) {
          log({ ev: 'entry_skip_open', count: open.count, stale }); return;
        }
        stale = true; log({ ev: 'entry_open_timeout', split: split.id });
      }
      delete state.entry_open_since;
      log({ ev: 'entry_skip_open', count: open.count, stale });
      // A stale-tag order appearing between the mint check and here must not
      // be adopted by the fresh record if it fills after the cancel: with no
      // position held yet, drop the record so the orphan guard owns any fill.
      if (gross <= 50 && !st.done && !st.stopped && !st.trimmed) {
        delete state.splits[split.id];
        state.flat_pending = split.id; delete state.flat_confirmed; delete state.flat_confirmed_at; save();
      }
      await cancelOwnOpen(Date.parse(split.close) - 120000); return;
    }
  }
  if (!Number.isFinite(st.entry_started_at)) { st.entry_started_at = now; save(); }
  log({ ev: 'entry', split: split.id, target_gross: targetGross, stage, gross: Math.round(gross), target: Math.round(target) });
  // Interleaved clips: one clip per leg per round, so a mid-entry death
  // leaves a scaled basket, not a single-leg position.
  const agg = aggregateBasket(pos);
  const needs = cfg.legs.map(leg => {
    const legPos = agg.find(p => p.symbol === leg.symbol && Number(p.qty) > 0);
    const legValue = agg.filter(p => p.symbol === leg.symbol)
      .reduce((a, p) => a + Math.sign(Number(p.qty)) * posValue(p), 0);
    return { leg, need: target * leg.weight - legValue,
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
