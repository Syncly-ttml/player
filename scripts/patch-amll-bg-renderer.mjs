import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const coreEntry = require.resolve("@applemusic-like-lyrics/core");
const distDir = dirname(coreEntry);
const files = ["amll-core.mjs", "amll-core.cjs"];

// AMLL's top-positioned background-vocal row is in normal flex layout.
// The upstream renderer continuously changes margin-top while its spring
// animation runs, forcing layout/reflow on every frame. Keep margin-top at
// the two endpoint values and only write it when the active state changes.
const originalPattern =
  /const\s+currentMarginTop\s*=\s*-this\.lastBgHeight\s*\*\s*\(\s*1\s*-\s*activeProgress\s*\)\s*;\s*bgStyle\.marginTop\s*=\s*`\$\{currentMarginTop\.toFixed\(1\)\}px`\s*;/g;
const patchedPattern =
  /const\s+targetMarginTop\s*=\s*this\.isActive\s*\?\s*0\s*:\s*-this\.lastBgHeight\s*;/;
const replacement = `const targetMarginTop = this.isActive ? 0 : -this.lastBgHeight;
const targetMarginTopText = \`${"${targetMarginTop.toFixed(1)}px"}\`;
if (bgStyle.marginTop !== targetMarginTopText) {
  bgStyle.marginTop = targetMarginTopText;
}`;

let patchedFiles = 0;
let alreadyPatchedFiles = 0;

for (const filename of files) {
  const path = join(distDir, filename);
  const source = await readFile(path, "utf8");
  const matches = source.match(originalPattern)?.length ?? 0;

  if (matches > 0) {
    const patched = source.replace(originalPattern, replacement);
    await writeFile(path, patched, "utf8");
    patchedFiles += 1;
    console.log(
      `[AMLL top-BG fix] ${filename}: patched ${matches} frame-by-frame margin update(s).`,
    );
    continue;
  }

  if (patchedPattern.test(source)) {
    alreadyPatchedFiles += 1;
    console.log(`[AMLL top-BG fix] ${filename}: already patched.`);
    continue;
  }

  throw new Error(
    `[AMLL top-BG fix] Could not find the expected top-background margin animation in ${filename}. The installed AMLL core version may have changed; refusing to build with an unpatched renderer.`,
  );
}

if (patchedFiles === 0 && alreadyPatchedFiles !== files.length) {
  throw new Error(
    "[AMLL top-BG fix] No renderer files were patched or verified.",
  );
}

console.log(
  `[AMLL top-BG fix] Complete. Newly patched files: ${patchedFiles}; already patched: ${alreadyPatchedFiles}.`,
);
