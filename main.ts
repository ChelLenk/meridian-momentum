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
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
/** Upper bound for a sane race manifest; anything larger is not ours. */
const MAX_MANIFEST_BYTES = 65_536;

/** Small FNV-1a fingerprint so logs can prove which manifest was shipped. */
function manifestFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

interface ManifestReport {
  bytes: number;
  fingerprint: string;
  topLevelKeys: string[];
}

/**
 * Validates a PREDICTED.json candidate before it is trusted or shipped:
 * it must exist, be a regular file of plausible size, parse as JSON, and
 * hold a plain object (not an array or scalar) at the top level. Throws
 * with a specific reason instead of letting a corrupt manifest through.
 */
function inspectManifest(path: string): ManifestReport {
  if (!existsSync(path)) throw new Error(`manifest missing at ${path}`);
  const info = statSync(path);
  if (!info.isFile()) throw new Error(`manifest at ${path} is not a regular file`);
  if (info.size < 2 || info.size > MAX_MANIFEST_BYTES) {
    throw new Error(`manifest at ${path} has implausible size ${info.size} bytes`);
  }
  const text = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`manifest at ${path} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`manifest at ${path} must contain a JSON object`);
  }
  return {
    bytes: info.size,
    fingerprint: manifestFingerprint(text),
    topLevelKeys: Object.keys(parsed as Record<string, unknown>).sort(),
  };
}

/** Source and shipped copy must agree byte-for-byte in size/fingerprint. */
function assertManifestCopied(source: ManifestReport, shipped: ManifestReport): void {
  if (source.bytes !== shipped.bytes || source.fingerprint !== shipped.fingerprint) {
    throw new Error(
      `manifest copy mismatch: source ${source.fingerprint}/${source.bytes}B ` +
        `vs shipped ${shipped.fingerprint}/${shipped.bytes}B`,
    );
  }
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  const sourceReport = inspectManifest(join(BOT_DIR, 'PREDICTED.json'));
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
  const shippedReport = inspectManifest(join(OUTPUT_DIR, 'PREDICTED.json'));
  assertManifestCopied(sourceReport, shippedReport);
  console.log(
    `PREDICTED.json shipped: ${shippedReport.bytes}B ` +
      `fingerprint=${shippedReport.fingerprint} keys=${shippedReport.topLevelKeys.join(',')}`,
  );
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
