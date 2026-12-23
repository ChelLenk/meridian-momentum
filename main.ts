// Meridian Momentum — sandbox hand-in for predicted-crypto-race-01.
// Live trading lives in node/bot.mjs: a cautious long-only momentum bot
// over BTC, ETH and SOL that reads Kraken hourly momentum, shrinks each
// position cap as realized volatility rises, and sends mf1-tagged orders
// to predicted.gg about every five minutes. Nothing trades in here.
// The sandbox contract is narrower: take the agent-binding receipt
// PREDICTED.json from the repository mount, prove it is a plausible JSON
// object, and drop an identical copy into the output mount. No network,
// no credentials — just a verified file hand-off.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';

// Mount points are overridable so the same file can be exercised locally
// against a scratch directory instead of the real /bot and /output.
const settings = {
  sourceDir: process.env.MAKEFUN_BOT_DIR ?? '/bot',
  outputDir: process.env.MAKEFUN_OUTPUT_DIR ?? '/output',
  manifestName: 'PREDICTED.json',
  // A bind receipt is a small JSON document. Anything beyond this ceiling
  // is some other file that wandered into the mount, not our manifest.
  largestPlausibleBytes: 64 * 1024,
  smallestPlausibleBytes: 2, // at minimum "{}"
} as const;
type ManifestDigest = { byteCount: number; checksum: string; sortedKeys: string[] };
// Cheap non-cryptographic checksum (djb2 xor variant) over the raw text.
// Its only job is to let the log line — and the source-vs-copy comparison
// below — identify exactly which manifest bytes were handed in.
function checksumOf(text: string): string {
  let acc = 5381;
  for (let index = 0; index < text.length; index += 1) {
    acc = ((acc * 33) ^ text.charCodeAt(index)) >>> 0;
  }
  return acc.toString(16).padStart(8, '0');
}
function fail(reason: string): never {
  throw new Error(reason);
}
// Read one manifest candidate and describe it, refusing anything that is
// missing, not a regular file, implausibly sized, unparseable, or not a
// plain JSON object. Each refusal names the specific defect so a failed
// hand-in is diagnosable from the sandbox log alone.
function describeManifest(candidatePath: string): ManifestDigest {
  if (!existsSync(candidatePath)) fail(`no manifest found at ${candidatePath}`);
  const stat = statSync(candidatePath);
  if (!stat.isFile()) fail(`${candidatePath} exists but is not a regular file`);
  if (stat.size < settings.smallestPlausibleBytes || stat.size > settings.largestPlausibleBytes) {
    fail(`${candidatePath} is ${stat.size} bytes, outside the plausible manifest range`);
  }
  const rawText = readFileSync(candidatePath, 'utf8');
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    fail(`${candidatePath} does not parse as JSON`);
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    fail(`${candidatePath} must hold a JSON object at the top level`);
  }
  return {
    byteCount: stat.size,
    checksum: checksumOf(rawText),
    sortedKeys: Object.keys(decoded as Record<string, unknown>).sort(),
  };
}
// The shipped copy must describe itself exactly as the source did.
function requireIdentical(source: ManifestDigest, shipped: ManifestDigest): void {
  if (source.byteCount !== shipped.byteCount || source.checksum !== shipped.checksum) {
    fail(
      `copied manifest diverged: source ${source.checksum}/${source.byteCount}B, ` +
        `output ${shipped.checksum}/${shipped.byteCount}B`,
    );
  }
}
function handInManifest(): ManifestDigest {
  const sourcePath = joinPath(settings.sourceDir, settings.manifestName);
  const outputPath = joinPath(settings.outputDir, settings.manifestName);
  // Validate before copying, so a corrupt receipt fails here rather than
  // being faithfully reproduced into the output mount.
  const sourceDigest = describeManifest(sourcePath);
  mkdirSync(settings.outputDir, { recursive: true });
  writeFileSync(outputPath, readFileSync(sourcePath));
  const shippedDigest = describeManifest(outputPath);
  requireIdentical(sourceDigest, shippedDigest);
  return shippedDigest;
}
try {
  const shipped = handInManifest();
  console.log(
    `${settings.manifestName} handed in: ${shipped.byteCount}B ` +
      `checksum=${shipped.checksum} keys=${shipped.sortedKeys.join(',')}`,
  );
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`could not hand in ${settings.manifestName} from ${settings.sourceDir}: ${message}`);
  process.exit(1);
}
