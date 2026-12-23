import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';

const root = process.cwd();
const distDir = path.join(root, 'dist');

async function main() {
  // Clean dist
  fs.rmSync(distDir, { recursive: true, force: true });

  // Stage 1: Main MV3 pages, background service worker, and ES workers
  await build({
    configFile: path.join(root, 'vite.config.ts'),
  });

  // Stage 2: Content script as self-contained IIFE (no top-level imports)
  await build({
    configFile: path.join(root, 'vite.content.config.ts'),
  });

  // Stage 3: Copy @hevcjs/core WASM assets to dist/wasm/
  const wasmSrcDir = path.join(root, 'node_modules/@hevcjs/core/dist/wasm');
  const wasmDestDir = path.join(distDir, 'wasm');
  fs.mkdirSync(wasmDestDir, { recursive: true });

  for (const file of ['hevc-decode.js', 'hevc-decode.wasm']) {
    const src = path.join(wasmSrcDir, file);
    const dest = path.join(wasmDestDir, file);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing WASM asset: ${src}`);
    }
    if (file === 'hevc-decode.js') {
      // Ensure ES Module Worker can import(wasmUrl) cleanly without importScripts or eval
      let jsCode = fs.readFileSync(src, 'utf8');
      if (!jsCode.includes('export default HEVCDecoderModule')) {
        jsCode += '\nexport default HEVCDecoderModule;\n';
      }
      fs.writeFileSync(dest, jsCode, 'utf8');
    } else {
      fs.copyFileSync(src, dest);
    }
  }

  // Verify manifest & icons
  const required = [
    'manifest.json',
    'content.js',
    'background.js',
    'src/player/index.html',
    'src/popup/index.html',
    'src/offscreen/index.html',
    'wasm/hevc-decode.js',
    'wasm/hevc-decode.wasm',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png',
  ];

  for (const rel of required) {
    const full = path.join(distDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Build verification failed: missing dist/${rel}`);
    }
  }

  console.log('VidMorph build complete -> dist/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
