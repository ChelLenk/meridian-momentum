// Meridian Momentum — predicted-crypto-01 hand-in entrypoint.
//
// The strategy itself is long-only across BTC, ETH and SOL: it follows
// hourly momentum read from Kraken's public feed, sizes each position
// down when realized volatility rises, and places tagged mf1 orders on
// a five-minute cadence from the live bot in node/bot.mjs.
//
// This sandbox file does none of that trading. It only hands in the
// declaration: PREDICTED.json is copied from the repository root (/bot)
// to /output/PREDICTED.json, with no network and no secrets involved.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
