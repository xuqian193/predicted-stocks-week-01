// Sandbox entrypoint: copies PREDICTED.json from the bot directory to the output directory.
// Live trading runs outside the sandbox; this file only publishes its predictions.
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

try {
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(join(botDir, "PREDICTED.json"), join(outputDir, "PREDICTED.json"));
} catch (err) {
  const error = err as Error;
  console.error(error.message ?? String(err));
  process.exit(1);
}
