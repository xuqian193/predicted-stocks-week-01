// Sandbox entrypoint (program/v1, Node 22, stdlib only): copies PREDICTED.json to /output.
// Live trading runs outside the sandbox (bot.mjs); sandbox has no network, env_secrets: false.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(OUTPUT_DIR, { recursive: true });
try { copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json')); }
catch (err) { console.error(`PREDICTED.json could not be copied: ${(err as Error).message}`); process.exit(1); }
