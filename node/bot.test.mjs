import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot, SYMBOLS, CUTS, clock, signal, unitValueUsd } from './bot.mjs';
import { base32, nonce } from './bind.mjs';

const minute = 60_000;
test('clock tapers, flattens, blocks rollover, holiday and race endpoints', () => {
  const c = CUTS[2];
  assert.equal(clock(c - 91 * minute).scale, 1);
  assert.equal(clock(c - 90 * minute).scale, 0.5);
  assert.equal(clock(c - 45 * minute).scale, 0.25);
  assert.equal(clock(c - 20 * minute).scale, 0);
  assert.equal(clock(c - 6 * minute).blocked, false);
  assert.equal(clock(c - 5 * minute).blocked, true);
  assert.equal(clock(c + 14 * minute).blocked, true);
  assert.equal(clock(c + 15 * minute).scale, 1);
  assert.equal(clock(Date.parse('2027-01-02T12:00:00Z')).blocked, true);
  assert.equal(clock(CUTS.at(-1)).blocked, true);
});
test('signal and USD unit conversion', () => {
  assert.equal(signal([1]), null);
  assert.equal(signal(Array(12).fill(1)), 0);
  assert.equal(signal([...Array(8).fill(1), ...Array(4).fill(1.01)]), 0.12);
  assert.equal(signal([...Array(8).fill(1), ...Array(4).fill(0.99)]), -0.12);
  assert.equal(unitValueUsd('EUR-USD.KRAKEN', 1.04), 1.04);
  assert.equal(unitValueUsd('USD-CAD.KRAKEN', 1.4), 1);
});
test('bind encoder uses lowercase unpadded RFC4648', () => {
  assert.equal(base32(Buffer.from('foobar')), 'mzxw6ytboi');
  assert.match(nonce('predicted-forex-week-01', 'account', 'agent'), /^mf1:[a-z2-7]{40}$/);
});
function fixture({ equity = 10000, positions = [], instruments = SYMBOLS.map(symbol => ({ symbol })), fills = [] } = {}) {
  const bot = new Bot({ CT_API_KEY: 'dummy', RACE_COMMIT8: '1234abcd', DRY_RUN: '1' });
  const requests = [];
  bot.api = async path => {
    requests.push(path);
    if (path === '/v1/account') return { equity: String(equity) };
    if (path === '/v1/positions') return positions;
    if (path.startsWith('/v1/instruments')) return { items: instruments };
    if (path === '/v1/fills') return { items: fills };
    throw new Error(`Unexpected ${path}`);
  };
  bot.prices = async now => {
    for (const s of SYMBOLS) bot.history.set(s, { at: now, prices: [...Array(8).fill(1), ...Array(4).fill(1.01)] });
    return new Map(SYMBOLS.map(s => [s, 1]));
  };
  return { bot, requests };
}
async function tick(bot, now) {
  const original = console.log;
  let log;
  console.log = line => { log = JSON.parse(line); };
  try { await bot.tick(now); } finally { console.log = original; }
  assert.equal(log.error, undefined);
  return log;
}
test('gross weights cap at 35%, order fields and unique attribution', async () => {
  const { bot, requests } = fixture();
  const log = await tick(bot, CUTS[0] - 180 * minute);
  assert.equal(log.orders.length, 4);
  assert.ok(Object.values(log.weights).reduce((a, b) => a + Math.abs(b), 0) <= 0.35 + 1e-12);
  const ids = new Set();
  for (const o of log.orders) {
    assert.equal(o.asset_class, 'fx');
    assert.equal(o.type, 'market');
    assert.equal(o.time_in_force, 'gtc');
    assert.match(o.client_order_id, /^mf1\.1234abcd\.\d+$/);
    assert.ok(Number(o.notional) <= 2000);
    ids.add(o.client_order_id);
  }
  assert.equal(ids.size, 4);
  assert.ok(requests.includes('/v1/instruments?asset_class=fx'));
});
test('flatten exact quantity even below rebalance threshold; close-only cannot increase', async () => {
  const { bot } = fixture({ positions: [{ symbol: SYMBOLS[0], qty: '1.234567' }, { symbol: SYMBOLS[1], qty: '-3000.12345' }] });
  const log = await tick(bot, CUTS[0] - 20 * minute);
  assert.equal(log.orders[0].qty, '1.234567');
  assert.equal(log.orders[0].side, 'sell');
  assert.equal(log.orders[1].qty, '2000.00');
  assert.equal(log.orders[1].side, 'buy');
  const limited = fixture({ instruments: [{ symbol: SYMBOLS[0], close_only: true }] });
  assert.equal((await tick(limited.bot, CUTS[0] - 180 * minute)).orders.length, 0);
});
test('drawdown stop pauses entries and flattens', async () => {
  const { bot } = fixture({ equity: 9700, positions: [{ symbol: SYMBOLS[0], qty: '10' }] });
  bot.state.peak = 10000;
  const now = CUTS[0] - 180 * minute;
  const log = await tick(bot, now);
  assert.equal(bot.state.pauseUntil, now + 60 * minute);
  assert.equal(log.orders.length, 1);
  assert.equal(log.orders[0].qty, '10');
});
test('closed tick makes no orders', async () => {
  const { bot } = fixture();
  assert.equal((await tick(bot, CUTS[3] + 60 * minute)).orders.length, 0);
});
test('campaign continues through 10 fills and closes its final held leg at 12', async () => {
  const fills = Array.from({ length: 9 }, () => ({ created_at: '2026-12-30T19:00:00Z' }));
  const positions = [];
  const { bot } = fixture({ fills, positions });
  const now = CUTS[2] - 110 * minute;
  await tick(bot, now);
  assert.equal(bot.state.fillCampaign, true);
  fills.push({ created_at: '2026-12-30T20:11:00Z' });
  positions.push({ symbol: SYMBOLS[0], qty: '300.123456' });
  const sell = await tick(bot, now + 5 * minute);
  assert.equal(sell.orders[0].side, 'sell');
  assert.equal(sell.orders[0].qty, '300.123456');
  fills.push({ created_at: '2026-12-30T20:16:00Z' });
  positions[0].qty = '0';
  const buy = await tick(bot, now + 10 * minute);
  assert.equal(buy.orders[0].notional, '300.00');
  fills.push({ created_at: '2026-12-30T20:21:00Z' });
  positions[0].qty = '299.98';
  const finalSell = await tick(bot, now + 15 * minute);
  assert.equal(bot.state.fillCampaign, false);
  assert.equal(finalSell.orders[0].side, 'sell');
  assert.equal(finalSell.orders[0].qty, '299.98');
});
test('sequence is saved before a real-mode mocked POST', async () => {
  const { bot } = fixture();
  bot.dry = false;
  let savedSeq;
  let posted = 0;
  bot.save = async () => { savedSeq = bot.state.seq; };
  const api = bot.api.bind(bot);
  bot.api = async (path, init) => {
    if (path === '/v1/orders') {
      const order = JSON.parse(init.body);
      assert.equal(order.client_order_id, `mf1.1234abcd.${savedSeq}`);
      posted++;
      return { order: { status: 'accepted' } };
    }
    return api(path, init);
  };
  await tick(bot, CUTS[0] - 180 * minute);
  assert.equal(posted, 4);
});
test('clock is rechecked immediately before placing an order', async () => {
  const { bot } = fixture();
  const now = CUTS[0] - 6 * minute;
  const prices = bot.prices.bind(bot);
  bot.prices = async at => {
    bot.tickStarted -= 2 * minute;
    return prices(at);
  };
  // Force a held position to require a flattening order.
  const api = bot.api.bind(bot);
  bot.api = path => path === '/v1/positions' ? [{ symbol: SYMBOLS[0], qty: '100' }] : api(path);
  const log = await tick(bot, now);
  assert.equal(log.orders.length, 0);
  assert.match(log.note, /clock changed/);
});
test('late fill round-trip persists pending intent and never posts in dry-run', async () => {
  const { bot } = fixture();
  const log = await tick(bot, CUTS[2] - 110 * minute);
  assert.equal(log.orders[0].symbol, SYMBOLS[0]);
  assert.equal(log.orders[0].notional, '300.00');
  assert.equal(bot.state.roundTrip.phase, 'buyPending');
});
