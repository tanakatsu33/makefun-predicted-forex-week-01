// Node 22, standard library only. Live execution is separate from main.ts.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SYMBOLS = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN'];
export const START = Date.parse('2026-12-27T18:38:00Z');
export const CUTS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'].map(d => Date.parse(`${d}T22:00:00Z`));
const MIN = 60_000;
const CLOSED_START = CUTS[3];
const CLOSED_END = Date.parse('2027-01-03T22:00:00Z');
const list = doc => Array.isArray(doc) ? doc : doc?.items ?? [];
const positive = n => Number.isFinite(n) && n > 0;
const floorQty = n => (Math.floor(n * 100) / 100).toFixed(2);

export function clock(now) {
  const minute = new Date(now).getUTCHours() * 60 + new Date(now).getUTCMinutes();
  const cut = CUTS.find(c => now < c + 15 * MIN);
  const blocked = now < START || now >= CUTS.at(-1) || (now >= CLOSED_START && now < CLOSED_END)
    || (minute >= 21 * 60 + 55 && minute < 22 * 60 + 15);
  let scale = 1;
  if (cut && now >= cut - 20 * MIN) scale = 0;
  else if (cut && now >= cut - 45 * MIN) scale = 0.25;
  else if (cut && now >= cut - 90 * MIN) scale = 0.5;
  return { blocked, scale, cut };
}

export function unitValueUsd(symbol, price) {
  if (symbol.split('.')[0].endsWith('-USD')) return price;
  if (symbol.startsWith('USD-')) return 1;
  throw new Error(`Unsupported USD conversion: ${symbol}`);
}

export function signal(closes) {
  if (closes.length < 12) return null;
  const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
  const slow = mean(closes.slice(-12));
  const rel = (mean(closes.slice(-4)) - slow) / slow;
  return Math.abs(rel) < 0.0003 ? 0 : Math.sign(rel) * Math.min(1, Math.abs(rel) / 0.002) * 0.12;
}

async function json(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}`);
  return res.json();
}

export class Bot {
  constructor(env = process.env) {
    this.key = env.CT_API_KEY;
    this.commit = env.RACE_COMMIT8?.toLowerCase();
    if (!this.key || !/^[a-f0-9]{8}$/.test(this.commit ?? '')) throw new Error('CT_API_KEY and 8-hex RACE_COMMIT8 required');
    this.base = (env.PREDICTED_API_URL || env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
    this.poll = Number(env.POLL_INTERVAL_SEC ?? 300);
    if (!positive(this.poll)) throw new Error('POLL_INTERVAL_SEC must be positive');
    this.dry = env.DRY_RUN === '1';
    this.path = resolve(env.BOT_STATE || fileURLToPath(new URL('../bot-state.json', import.meta.url)));
    this.history = new Map();
    this.state = { peak: 0, pauseUntil: 0, seq: Math.floor(Date.now() / 1000), roundTrip: null, fillCampaign: false };
  }
  api(path, init = {}) {
    return json(`${this.base}${path}`, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${this.key}` } });
  }
  async load() {
    try {
      const saved = JSON.parse(await readFile(this.path, 'utf8'));
      if (!Number.isSafeInteger(saved.seq) || saved.seq < 0 || !Number.isFinite(saved.peak) || saved.peak < 0
          || !Number.isFinite(saved.pauseUntil) || saved.pauseUntil < 0) throw new Error('Invalid bot state; refusing to reset sequence');
      this.state = saved;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  async save() {
    if (this.dry) return;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(`${this.path}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
    await rename(`${this.path}.tmp`, this.path);
  }
  async seed() {
    await Promise.all(SYMBOLS.map(async symbol => {
      try {
        const pair = symbol.slice(0, 7).replace('-', '');
        const doc = await json(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=5`);
        if (doc.error?.length) throw new Error('Kraken OHLC error');
        const candles = Object.entries(doc.result ?? {}).find(([key]) => key !== 'last')?.[1];
        // Kraken's last candle is still forming; seed with completed closes only.
        const prices = candles?.slice(0, -1).slice(-40).map(c => Number(c[4])).filter(positive);
        if (!prices?.length) throw new Error('No OHLC closes');
        this.history.set(symbol, { at: Date.now(), prices });
      } catch { /* Ticker accumulation is the fallback. */ }
    }));
  }
  async prices(now) {
    const query = SYMBOLS.map(s => s.slice(0, 7).replace('-', '')).join(',');
    const doc = await json(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
    if (doc.error?.length || !doc.result) throw new Error('Kraken ticker unavailable');
    const prices = new Map();
    for (const symbol of SYMBOLS) {
      const ticker = doc.result[symbol.slice(0, 7).replace('-', '/')];
      const ask = Number(ticker?.a?.[0]), bid = Number(ticker?.b?.[0]);
      if (!positive(ask) || !positive(bid)) continue;
      const price = (ask + bid) / 2;
      prices.set(symbol, price);
      const last = this.history.get(symbol);
      const history = last && now - last.at <= 4 * this.poll * 1000 ? last.prices : [];
      history.push(price);
      this.history.set(symbol, { at: now, prices: history.slice(-40) });
    }
    return prices;
  }
  async fills() {
    const result = [];
    let path = '/v1/fills';
    const seen = new Set();
    while (path) {
      const doc = await this.api(path);
      result.push(...list(doc));
      const next = doc.next_cursor;
      if (next && seen.has(next)) throw new Error('Repeated fills cursor');
      if (next) seen.add(next);
      path = next ? `/v1/fills?cursor=${encodeURIComponent(next)}` : null;
    }
    return result.filter(f => {
      const raw = f.filled_at ?? f.executed_at ?? f.created_at ?? f.timestamp;
      const at = typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw);
      return at >= START && at <= CUTS.at(-1);
    });
  }
  async order(symbol, side, size, log, extra = {}) {
    const currentClock = clock(this.tickNow + Date.now() - this.tickStarted);
    if (currentClock.blocked) { log.note = 'Order suppressed: market clock changed during tick'; return; }
    if (size.notional && (currentClock.scale === 0 || currentClock.scale < this.tickScale)) {
      log.note = 'Entry suppressed: taper boundary crossed during tick';
      return;
    }
    if (this.state.seq >= Number.MAX_SAFE_INTEGER) throw new Error('Order sequence exhausted');
    this.state.seq++;
    const request = { client_order_id: `mf1.${this.commit}.${this.state.seq}`, symbol, asset_class: 'fx', side,
      type: 'market', time_in_force: 'gtc', ...size };
    // Reserve IDs and round-trip intent before network I/O; never reuse after timeout/restart.
    Object.assign(this.state, extra);
    await this.save();
    if (this.dry) { log.orders.push({ dry_run: true, ...request }); return; }
    try {
      const result = await this.api('/v1/orders', { method: 'POST', body: JSON.stringify(request) });
      log.orders.push({ ...request, status: result.order?.status ?? 'accepted' });
    } catch (e) { log.orders.push({ ...request, error: e.message }); }
  }
  async tick(now = Date.now()) {
    this.tickNow = now;
    this.tickStarted = Date.now();
    this.tickScale = clock(now).scale;
    const log = { time: new Date(now).toISOString(), equity: null, weights: {}, orders: [] };
    try {
      const [account, positionDoc, instrumentDoc, fills] = await Promise.all([
        this.api('/v1/account'), this.api('/v1/positions'), this.api('/v1/instruments?asset_class=fx'), this.fills(),
      ]);
      const equity = Number(account.equity);
      if (!positive(equity)) throw new Error('Invalid equity');
      log.equity = equity;
      this.state.peak = Math.max(this.state.peak, equity);
      if (equity < this.state.peak * 0.98 && now >= this.state.pauseUntil) {
        this.state.pauseUntil = now + 60 * MIN;
        this.state.peak = equity; // Re-arm the stop from the post-stop equity, not an unreachable old peak.
      }
      await this.save();
      const market = clock(now);
      if (market.blocked) { log.note = 'Market closed, rollover pause, or outside race window'; return; }
      const positions = new Map(list(positionDoc).map(p => [p.symbol, { qty: Number(p.qty), text: String(p.qty) }]));
      for (const pos of positions.values()) if (!Number.isFinite(pos.qty)) throw new Error('Invalid position quantity');
      const instruments = new Map(list(instrumentDoc).map(i => [i.symbol, i]));
      const prices = await this.prices(now);
      const paused = now < this.state.pauseUntil;
      for (const symbol of SYMBOLS) {
        const hist = this.history.get(symbol);
        log.weights[symbol] = paused || market.scale === 0 ? 0 : (hist && now - hist.at <= 4 * this.poll * 1000 ? signal(hist.prices) : null);
      }
      const gross = Object.values(log.weights).reduce((sum, w) => sum + Math.abs(w ?? 0), 0);
      for (const s of SYMBOLS) if (log.weights[s] !== null) log.weights[s] *= Math.min(1, 0.35 / (gross || 1)) * market.scale;
      const eur = SYMBOLS[0];
      const eurPos = positions.get(eur) ?? { qty: 0, text: '0' };
      let rt = this.state.roundTrip;
      // Confirm a buy from the actual position change, never infer a fill from acceptance.
      if (rt?.phase === 'buyPending' && eurPos.qty > rt.beforeQty) {
        rt = this.state.roundTrip = { phase: 'holding', qty: eurPos.qty - rt.beforeQty };
        await this.save();
      } else if (rt?.phase === 'sellPending' && eurPos.qty <= rt.beforeQty - rt.qty + 1e-8) {
        rt = this.state.roundTrip = null;
        await this.save();
      }
      const eligible = market.cut >= CUTS[2] && now >= market.cut - 120 * MIN && now < market.cut - 25 * MIN;
      if (eligible && fills.length < 10) this.state.fillCampaign = true;
      if (fills.length >= 12) this.state.fillCampaign = false;
      await this.save();
      // Always complete an existing held leg during the eligible interval, even if fill 12 just arrived.
      if (eligible && !paused && market.scale > 0) {
        if (!rt && this.state.fillCampaign && eurPos.qty >= 0 && instruments.has(eur)
            && !instruments.get(eur).close_only && equity * 0.20 >= 300 && prices.has(eur)) {
          rt = { phase: 'buyPending', beforeQty: eurPos.qty };
          await this.order(eur, 'buy', { notional: '300.00' }, log, { roundTrip: rt });
        } else if (rt?.phase === 'holding' && prices.has(eur)) {
          const cap = equity * 0.20 / unitValueUsd(eur, prices.get(eur));
          const held = Math.min(rt.qty, Math.max(0, eurPos.qty));
          const qty = held === eurPos.qty && held <= cap ? eurPos.text : floorQty(Math.min(held, cap));
          if (Number(qty) > 0) {
            rt = { phase: 'sellPending', beforeQty: eurPos.qty, qty: Number(qty) };
            await this.order(eur, 'sell', { qty }, log, { roundTrip: rt });
          }
        }
      }
      for (const symbol of SYMBOLS) {
        const pos = positions.get(symbol) ?? { qty: 0, text: '0' };
        const instrument = instruments.get(symbol);
        let weight = log.weights[symbol];
        if (!instrument || instrument.close_only) weight = 0;
        if (symbol === eur && this.state.roundTrip && !paused && market.scale > 0
            && instrument && !instrument.close_only) continue;
        if (weight === null) continue;
        const price = prices.get(symbol);
        if (!price) continue;
        const unit = unitValueUsd(symbol, price);
        const current = pos.qty * unit;
        const target = weight * equity;
        const delta = target - current;
        const flatten = target === 0 && pos.qty !== 0;
        if (!flatten && Math.abs(delta) < Math.max(25, equity * 0.003)) continue;
        if (delta === 0) continue;
        const amount = Math.min(Math.abs(delta), equity * 0.20);
        const side = delta > 0 ? 'buy' : 'sell';
        const reduction = pos.qty !== 0 && Math.sign(delta) !== Math.sign(pos.qty);
        let size;
        if (reduction) {
          const full = Math.abs(current) <= amount;
          const qty = full ? pos.text.replace(/^-/, '') : floorQty(Math.min(Math.abs(pos.qty), amount / unit));
          if (!(Number(qty) > 0)) continue;
          size = { qty };
        } else {
          if (!instrument || instrument.close_only || paused || market.scale === 0) continue;
          const notional = (Math.floor(amount * 100) / 100).toFixed(2);
          if (!(Number(notional) > 0)) continue;
          size = { notional };
        }
        await this.order(symbol, side, size, log);
      }
      if ((paused || market.scale === 0) && eurPos.qty === 0 && this.state.roundTrip) {
        this.state.roundTrip = null;
        await this.save();
      }
      log.windowFills = fills.length;
    } catch (e) { log.error = e.message; }
    finally { console.log(JSON.stringify(log)); }
  }
}

async function main() {
  const bot = new Bot();
  await bot.load();
  await bot.seed();
  do {
    await bot.tick();
    if (process.env.ONCE === '1') break;
    await new Promise(resolve => setTimeout(resolve, bot.poll * 1000));
  } while (true);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
}
