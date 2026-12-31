// Last Train Express — live paper-trading bot for predicted-crypto-week-02.
//
// Objective: maximize MPPM(gamma=10) over eight UTC daily splits, entering
// mid-window (the first splits are already flat), so the remaining days
// must earn hard: roughly +1.4%/day for MPPM 3, +5%/day for MPPM 10.
// That takes real leverage, but gamma=10 also buries any entry with one
// big down day, and a single liquidation scores the floor (-100). So this
// bot runs hot with a tight leash:
//
// - Universe: BTC and ETH perpetuals (BTC-PERP.HYPERLIQUID,
//   ETH-PERP.HYPERLIQUID), long or short, leverage capped by the venue
//   at 5x. One coin at a time: whichever shows the stronger trend.
// - Signal: 15-minute Hyperliquid candles; EMA12 vs EMA48 plus 4h
//   momentum must agree on direction. No agreement, no position.
// - Size: target notional 4.8x equity on the chosen coin (about 96%
//   margin at 5x), built in chunks because one order may open or add at
//   most 25% of equity. Chunks are capped at 24% to stay inside the cap.
// - Stop: exit everything if price moves 1.5% against average entry
//   (about -7.2% of equity at target size), then cool down 10 minutes.
//   Liquidation sits near a 20% adverse move at 5x; the stop keeps the
//   bot an order of magnitude away from it.
// - Trailing take-profit: once unrealized profit peaks above +12% of
//   equity, exit if it retraces below 35% of that peak, cool down
//   15 minutes, and let the signal re-enter if the trend still runs.
// - Flip: a strong opposite signal flattens the position; the next ticks
//   build the other side.
// - Daily guard: if the UTC day is down 15% from its starting equity,
//   stay flat for the rest of that UTC day. One ruined split cannot be
//   averaged away under gamma=10.
// - End of race: no new entries after 2027-01-04T21:00Z and flatten
//   everything from 2027-01-04T21:30Z, ahead of the 21:54Z deadline, so
//   the final split locks in instead of riding an open position.
// - Every order is tagged mf1.<commit8>.<n>; the sequence and risk state
//   persist in a state file so a restart resumes instead of resetting.
// - Prices come from Hyperliquid's public info API (predicted.gg serves
//   no quotes). Flatten orders use held quantity directly and never
//   depend on a quote succeeding.
//
// Env: CT_API_KEY, RACE_COMMIT8, optional STATE_FILE, POLL_SEC, DRY_RUN=1.
import fs from 'node:fs';

const API = 'https://api.predicted.gg';
const HL = 'https://api.hyperliquid.xyz/info';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const COINS = [
  { base: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID' },
  { base: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID' },
];
const TARGET_NOTIONAL_X = 4.8;      // target notional as multiple of equity
const CHUNK_FRAC = 0.24;            // per-order cap is 25% of equity; stay inside
const REBALANCE_BAND_X = 0.35;      // adjust only if off target by >0.35x equity
const STOP_PCT = 0.015;             // 1.5% adverse price move from avg entry
const TRAIL_ARM_FRAC = 0.12;        // arm trailing exit at +12% equity peak
const TRAIL_KEEP_FRAC = 0.35;       // exit if profit falls below 35% of peak
const DAILY_LOSS_GUARD = 0.15;      // flat for the UTC day at -15%
const STOP_COOLDOWN_MS = 10 * 60 * 1000;
const TRAIL_COOLDOWN_MS = 15 * 60 * 1000;
const NO_ENTRY_AFTER = Date.parse('2027-01-04T21:00:00Z');
const FLATTEN_AFTER = Date.parse('2027-01-04T21:30:00Z');
const STATE_FILE = process.env.STATE_FILE || '/home/hatch/workspace/makefun/predicted-crypto/bot-state.json';
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC || 60));
const DRY_RUN = process.env.DRY_RUN === '1';

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { seq: 0, cooldownUntil: 0, peakProfit: 0, dayKey: '', dayStartEquity: 0, dayHalted: false }; }
}
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

async function api(method, path, body) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY missing');
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(API + path, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      const t = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status} ${path}: ${t.slice(0, 300)}`);
      return JSON.parse(t);
    } catch (e) {
      if (i === 3) throw e;
      await sleep(4000);
    }
  }
}

async function hl(body) {
  const r = await fetch(HL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`hyperliquid HTTP ${r.status}`);
  return r.json();
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

// Trend score for one coin from 15m candles: EMA spread and 4h momentum,
// both as fractions. Direction needs both to agree; strength ranks coins.
async function signal(base) {
  const now = Date.now();
  const candles = await hl({
    type: 'candleSnapshot',
    req: { coin: base, interval: '15m', startTime: now - 36 * 3600 * 1000, endTime: now },
  });
  const closes = candles.map((c) => Number(c.c)).filter(Number.isFinite);
  if (closes.length < 60) throw new Error(`${base}: only ${closes.length} candles`);
  const price = closes[closes.length - 1];
  const spread = (ema(closes, 12) - ema(closes, 48)) / price;
  const momentum = price / closes[closes.length - 17] - 1; // 4 hours
  const dir = spread > 0 && momentum > 0 ? 1 : spread < 0 && momentum < 0 ? -1 : 0;
  const strength = Math.abs(spread) + Math.abs(momentum) / 4;
  return { price, spread, momentum, dir, strength };
}

async function placeOrder(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${process.env.RACE_COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', ...req };
  if (DRY_RUN) { log('DRY', JSON.stringify(body)); saveState(state); return null; }
  const accepted = await api('POST', '/v1/orders', body);
  saveState(state);
  log('ORDER', body.side, body.symbol, body.notional ? `$${body.notional}` : body.qty,
    clientOrderId, accepted.order?.status || 'accepted', accepted.receipt?.order_id || '');
  return accepted;
}

// Close a whole position with held quantity; never depends on a quote.
async function flattenPosition(state, symbol, qty) {
  if (!qty) return;
  const side = qty > 0 ? 'sell' : 'buy';
  await placeOrder(state, { symbol, side, qty: Math.abs(qty).toFixed(6) });
}

async function tick(state) {
  const now = Date.now();
  const account = await api('GET', '/v1/account');
  const equity = Number(account.domains?.find((d) => d.domain === 'crypto_perp')?.domain_equity ?? account.cash);
  const posDoc = await api('GET', '/v1/positions');
  const positions = new Map((posDoc.items || []).map((p) => [p.symbol, p]));

  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey; state.dayStartEquity = equity; state.dayHalted = false; saveState(state);
  }
  if (!state.dayHalted && state.dayStartEquity > 0 && equity < state.dayStartEquity * (1 - DAILY_LOSS_GUARD)) {
    state.dayHalted = true; saveState(state);
    log('DAILY GUARD tripped', dayKey, 'equity', equity, 'dayStart', state.dayStartEquity);
  }

  const signals = {};
  for (const c of COINS) {
    try { signals[c.base] = await signal(c.base); }
    catch (e) { log('signal fail', c.base, e.message); }
  }
  const ranked = COINS.filter((c) => signals[c.base]?.dir !== 0)
    .sort((a, b) => signals[b.base].strength - signals[a.base].strength);
  let pick = ranked[0] || null;

  const held = COINS.map((c) => ({ ...c, pos: positions.get(c.symbol) }))
    .filter((c) => Number(c.pos?.qty || 0) !== 0);
  // Hysteresis: BTC and ETH trend strength are usually near-identical, so
  // a naive argmax flip-flops the pick every tick and churns the position
  // for fees. Keep the held coin while its signal still agrees with the
  // position, unless the other coin is at least 25% stronger.
  const heldCoin = held[0];
  if (heldCoin && pick && pick.base !== heldCoin.base) {
    const hs = signals[heldCoin.base];
    if (hs && hs.dir === Math.sign(Number(heldCoin.pos.qty)) &&
        signals[pick.base].strength < hs.strength * 1.25) {
      pick = COINS.find((c) => c.base === heldCoin.base);
    }
  }
  const pickSig = pick ? signals[pick.base] : null;
  log('tick equity', equity.toFixed(2),
    COINS.map((c) => `${c.base} ${signals[c.base] ? `${signals[c.base].price} dir${signals[c.base].dir} s${signals[c.base].strength.toFixed(4)}` : 'n/a'}`).join(' | '),
    'held', held.map((c) => `${c.base}:${c.pos.qty}`).join(',') || 'flat',
    state.dayHalted ? 'DAY-HALTED' : '', now < state.cooldownUntil ? 'COOLDOWN' : '');

  const mustFlat = now >= FLATTEN_AFTER || state.dayHalted;
  // Exit anything that is not the current pick in the current direction,
  // and everything when flat is required. Per-position failure isolation:
  // one rejected order must not starve the rest of the tick.
  for (const c of held) {
    const qty = Number(c.pos.qty);
    const sig = signals[c.base];
    const avg = Number(c.pos.avg_entry_price || c.pos.average_entry_price || c.pos.avg_cost || 0);
    let reason = null;
    if (mustFlat) reason = 'must-flat';
    else if (!pick || pick.base !== c.base) reason = 'not-pick';
    else if (Math.sign(qty) !== pickSig.dir) reason = 'flip';
    else if (sig && avg > 0 && (sig.price / avg - 1) * Math.sign(qty) < -STOP_PCT) reason = 'stop';
    if (reason) {
      try {
        await flattenPosition(state, c.symbol, qty);
        log('EXIT', c.base, reason, 'qty', qty, 'avg', avg, 'price', sig?.price);
        if (reason === 'stop') { state.cooldownUntil = now + STOP_COOLDOWN_MS; state.peakProfit = 0; saveState(state); }
        if (reason === 'flip' || reason === 'not-pick') { state.peakProfit = 0; saveState(state); }
      } catch (e) { log('exit fail', c.base, e.message); }
      return; // one structural change per tick; next tick reassesses
    }
  }
  if (mustFlat || !pick || now >= NO_ENTRY_AFTER || now < state.cooldownUntil) return;

  // Trailing take-profit on the held pick.
  const pos = positions.get(pick.symbol);
  const qty = Number(pos?.qty || 0);
  const avg = Number(pos?.avg_entry_price || pos?.average_entry_price || pos?.avg_cost || 0);
  if (qty !== 0 && avg > 0) {
    const profit = (pickSig.price - avg) * qty; // signed qty handles shorts
    if (profit > state.peakProfit) { state.peakProfit = profit; saveState(state); }
    if (state.peakProfit > equity * TRAIL_ARM_FRAC && profit < state.peakProfit * TRAIL_KEEP_FRAC) {
      try {
        await flattenPosition(state, pick.symbol, qty);
        log('EXIT', pick.base, 'trail', 'profit', profit.toFixed(2), 'peak', state.peakProfit.toFixed(2));
        state.cooldownUntil = now + TRAIL_COOLDOWN_MS; state.peakProfit = 0; saveState(state);
      } catch (e) { log('trail exit fail', pick.base, e.message); }
      return;
    }
  } else if (state.peakProfit !== 0) { state.peakProfit = 0; saveState(state); }

  // Build toward target notional in chunks under the 25% order cap.
  const currentNotional = qty * pickSig.price; // signed
  const targetNotional = pickSig.dir * TARGET_NOTIONAL_X * equity;
  const delta = targetNotional - currentNotional;
  if (Math.abs(delta) < REBALANCE_BAND_X * equity) return;
  const chunk = Math.sign(delta) * Math.min(Math.abs(delta), CHUNK_FRAC * equity);
  try {
    if (chunk > 0) {
      await placeOrder(state, { symbol: pick.symbol, side: 'buy', notional: chunk.toFixed(2) });
    } else {
      // Selling: reduce a long by quantity, or open/add a short by notional.
      if (qty > 0) await placeOrder(state, { symbol: pick.symbol, side: 'sell', qty: Math.min(qty, Math.abs(chunk) / pickSig.price).toFixed(6) });
      else await placeOrder(state, { symbol: pick.symbol, side: 'sell', notional: Math.abs(chunk).toFixed(2) });
    }
    log('BUILD', pick.base, 'dir', pickSig.dir, 'chunk$', chunk.toFixed(2), 'target$', targetNotional.toFixed(2));
  } catch (e) { log('build fail', pick.base, e.message); }
}

const state = loadState();
log('bot start', 'commit8', process.env.RACE_COMMIT8, 'dry', DRY_RUN, 'seq', state.seq);
while (true) {
  try { await tick(state); } catch (e) { log('tick error', e.message); }
  await sleep(POLL_SEC * 1000);
}
