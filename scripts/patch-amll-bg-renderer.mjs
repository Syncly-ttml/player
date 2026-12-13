import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

// Temporary diagnostic helper. It deliberately does NOT patch the renderer:
// the previous pattern did not match the actual published Core 0.6.0 bundle.
// Print the real relevant bundle snippets in GitHub Actions so the next patch
// can be based on the exact installed code instead of a guessed pattern.
const require = createRequire(import.meta.url);

let coreEntry;
try {
  coreEntry = require.resolve("@applemusic-like-lyrics/core");
} catch (error) {
  console.warn("[AMLL top-BG diagnostic] Could not resolve AMLL Core:", error);
  process.exit(0);
}

const distDir = dirname(coreEntry);
console.log(`[AMLL top-BG diagnostic] Core entry: ${coreEntry}`);

let files;
try {
  files = await readdir(distDir);
} catch (error) {
  console.warn(`[AMLL top-BG diagnostic] Cannot list ${distDir}:`, error);
  process.exit(0);
}

const candidates = files.filter((name) => /amll-core.*\.(mjs|cjs|js)$/i.test(name));
console.log(`[AMLL top-BG diagnostic] Bundle candidates: ${candidates.join(", ") || "none"}`);

const terms = /margin.?top|marginTop|bgWrapperTop|lastBgHeight|activeProgress|background/gi;
const maxMatchesPerFile = 18;
const radius = 260;

for (const filename of candidates) {
  const path = join(distDir, filename);
  let source;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    console.warn(`[AMLL top-BG diagnostic] Cannot read ${path}:`, error);
    continue;
  }

  console.log(`\n[AMLL top-BG diagnostic] ${filename}: ${source.length} characters`);
  const matches = [...source.matchAll(terms)].slice(0, maxMatchesPerFile);
  if (matches.length === 0) {
    console.log("[AMLL top-BG diagnostic] No matching terms found.");
    continue;
  }

  matches.forEach((match, index) => {
    const start = Math.max(0, (match.index ?? 0) - radius);
    const end = Math.min(source.length, (match.index ?? 0) + radius);
    const snippet = source.slice(start, end).replace(/\s+/g, " ");
    console.log(`\n[AMLL top-BG diagnostic] ${filename} match ${index + 1}: ${snippet}`);
  });
}

console.log("\n[AMLL top-BG diagnostic] Diagnostic complete. No renderer changes were made.");
