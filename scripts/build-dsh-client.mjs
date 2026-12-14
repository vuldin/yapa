#!/usr/bin/env node
// Build the browser half of the DSH bundle: the client module system expects
// one classic script that registers a lazy factory under the package name.
// Bundle the TypeScript entry to CJS with React external, then wrap it in that
// registration.
//
// Usage: npm run build -w packages/dsh   (after @yapa/core's build)

import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'packages/dsh/package.json'), 'utf8'));
const outfile = join(root, 'packages/dsh/dist/client.js');

await build({
  entryPoints: [join(root, 'packages/dsh/src/client/index.ts')],
  outfile,
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  // The Web client's baseline module table supplies React to every plugin.
  external: ['react'],
  legalComments: 'none',
  logLevel: 'warning',
});

const body = readFileSync(outfile, 'utf8');
writeFileSync(
  outfile,
  `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:require=>{var module={exports:{}};var exports=module.exports;${body}\nreturn module.exports;}});\n`,
);

console.log('dsh client built: packages/dsh/dist/client.js');
