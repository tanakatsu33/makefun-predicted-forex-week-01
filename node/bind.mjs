// Explicit operator-only bind helper. Never invoked by main.ts or the trading bot.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function base32(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, buffer = 0, out = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(buffer >>> bits) & 31];
    }
  }
  if (bits) out += alphabet[(buffer << (5 - bits)) & 31];
  return out;
}
export function nonce(slug, account, agent) {
  return `mf1:${base32(createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${account}\n${agent}`).digest()).slice(0, 40)}`;
}
function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
async function main() {
  const key = required('CT_API_KEY');
  const account = required('MAKEFUN_ACCOUNT_ID');
  const agent = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE');
  const tag = nonce('predicted-forex-week-01', account, agent);
  const base = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const response = await fetch(`${base}/v1/orders`, {
    method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ client_order_id: tag, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
      type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' }),
  });
  if (!response.ok) throw new Error(`Bind HTTP ${response.status}`);
  const accepted = await response.json();
  if (!accepted.order || !accepted.receipt) throw new Error('Expected OrderAccepted {order, receipt}');
  const output = fileURLToPath(new URL('../PREDICTED.json', import.meta.url));
  await writeFile(output, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`Saved bind receipt for @${handle}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
}
