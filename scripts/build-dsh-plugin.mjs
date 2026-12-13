#!/usr/bin/env node
// Build the DeepSeek Harness bundle in packages/dsh/dist: bundle the plugin
// entry with @yapa/core inlined so the published package needs no unpublished
// workspace dependency. Official DSH packages stay external (the harness
// provides them), and the two heavy runtime dependencies stay external and are
// declared in package.json: the embedder (WASM/native ORT) and pg.
//
// Usage: npm run build -w packages/dsh   (after @yapa/core's own build)

import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: { index: join(root, 'packages/dsh/src/index.ts') },
  outfile: join(root, 'packages/dsh/dist/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['@deepseek-ai/*', '@huggingface/transformers', 'pg'],
  alias: { '@yapa/core': join(root, 'packages/core/src/index.ts') },
  // CJS deps bundled into ESM still call require(); give them one.
  banner: { js: "import { createRequire as __yapaCreateRequire } from 'node:module'; const require = __yapaCreateRequire(import.meta.url);" },
  legalComments: 'none',
  logLevel: 'warning',
});

console.log('dsh bundle built: packages/dsh/dist/index.js');
