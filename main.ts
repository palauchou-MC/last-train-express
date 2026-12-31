// Last Train Express sandbox entrypoint (predicted-crypto-week-02, Node 22).
// The live bot trades BTC/ETH perpetuals on predicted.gg from our own machine
// (node/bot.mjs, leveraged momentum with a tight stop); this sandbox step only
// hands the bind receipt to the grader, so it copies PREDICTED.json from the
// repository root to /output and fails loudly if the receipt is missing.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const receiptPath = join(BOT_DIR, 'PREDICTED.json');
mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(receiptPath, join(OUTPUT_DIR, 'PREDICTED.json'));
  console.log(`Last Train Express: bind receipt copied from ${receiptPath}`);
} catch (err) {
  console.error(`bind receipt missing at ${receiptPath}: ${(err as Error).message}`);
  process.exit(1);
}
