#!/usr/bin/env node
/**
 * Build the two GitHub release assets deterministically:
 *
 *   vuldin-yapa-<version>.tgz       the npm package (no dependencies)
 *   vuldin-yapa-<version>-dsh.tgz   the package with its runtime dependencies
 *                                   bundled, for a clean profile
 *
 * The bundled asset must not include onnxruntime's optional GPU providers:
 * they add ~273 MB and the local embedder runs on CPU. It also carries
 * `bundledDependencies` so npm packs the dependency tree, matching the 1.22.x
 * release shape. The build fails if a provider library survives or the
 * compressed bundle exceeds the size budget.
 *
 * Usage:
 *   node scripts/build-release-assets.mjs [version] [outDir]
 *   node scripts/build-release-assets.mjs --verify <path-to-dsh.tgz>
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = '@vuldin/yapa';
const MAX_BUNDLE_BYTES = 250 * 1024 * 1024;

const run = (cmd, args, cwd = ROOT) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const runOut = (cmd, args, cwd = ROOT) => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();

const packageVersion = () => JSON.parse(readFileSync(join(ROOT, 'packages/dsh/package.json'), 'utf8')).version;

/** Delete onnxruntime's optional GPU provider libraries from a staged package. */
export function pruneProviderFiles(packageDir) {
  const bin = join(packageDir, 'node_modules/onnxruntime-node/bin');
  if (!existsSync(bin)) return [];
  const removed = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() && entry.name.includes('onnxruntime_providers_')) {
        rmSync(path);
        removed.push(path.slice(packageDir.length + 1));
      }
    }
  };
  walk(bin);
  return removed;
}

/** Provider libraries anywhere in the tar listing (the release-blocking regression). */
export function providerEntries(listing) {
  return listing.split('\n').filter(line => line.includes('onnxruntime_providers_'));
}

export function bundleManifest(packageJson) {
  const p = JSON.parse(packageJson);
  delete p.devDependencies;
  p.bundledDependencies = [...new Set([...(p.bundledDependencies ?? []), '@huggingface/transformers', 'pg'])];
  return `${JSON.stringify(p, null, 2)}\n`;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function formatMb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function verifyNoProviders(tarball) {
  const listing = runOut('tar', ['-tzf', tarball]);
  const bad = providerEntries(listing);
  if (bad.length) throw new Error(`bundled asset includes GPU provider libraries: ${bad.slice(0, 5).join(', ')}`);
}

function verifyBundle(tarball, expectedVersion) {
  if (!existsSync(tarball)) throw new Error(`missing ${tarball}`);
  const size = statSync(tarball).size;
  if (size > MAX_BUNDLE_BYTES) {
    throw new Error(`bundled asset is ${formatMb(size)} (budget ${formatMb(MAX_BUNDLE_BYTES)}); prune it before uploading`);
  }
  verifyNoProviders(tarball);
  const listing = runOut('tar', ['-tzf', tarball]);
  if (!listing.includes('package/node_modules/@huggingface/transformers/')) {
    throw new Error('bundled asset has no @huggingface/transformers in node_modules');
  }
  const manifest = JSON.parse(runOut('tar', ['-xOzf', tarball, 'package/package.json']));
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(`bundled asset version is ${manifest.version}, expected ${expectedVersion}`);
  }
  if (!Array.isArray(manifest.bundledDependencies)
    || !manifest.bundledDependencies.includes('@huggingface/transformers')
    || !manifest.bundledDependencies.includes('pg')) {
    throw new Error('bundled asset is missing bundledDependencies; it will reinstall dependencies on a clean profile');
  }
  return { size, version: manifest.version };
}

export function buildReleaseAssets({ version = packageVersion(), outDir = join(ROOT, '.cache/release-assets', version) } = {}) {
  outDir = resolve(outDir);
  const npmName = `vuldin-yapa-${version}.tgz`;
  const bundledName = `vuldin-yapa-${version}-dsh.tgz`;
    const npmTarball = join(outDir, npmName);
  const bundledTarball = join(outDir, bundledName);
  const work = join(outDir, '.work');
  const staging = join(work, 'staging');
  const packDir = join(work, 'pack');
  let keepWork = false;

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  try {
    // 1. The npm asset: exactly what `npm publish` uploads.
    run('npm', ['pack', '-w', PACKAGE, '--pack-destination', outDir]);
    if (!existsSync(npmTarball)) throw new Error(`npm pack did not create ${npmTarball}`);
    if (runOut('tar', ['-tzf', npmTarball]).includes('/node_modules/')) {
      throw new Error('the npm asset unexpectedly contains node_modules; it must stay dependency-free');
    }

    // 2. The bundled asset: install the package's runtime deps, prune GPU
    // providers, then let npm pack the bundledDependencies tree.
    mkdirSync(staging, { recursive: true });
    run('tar', ['-xzf', npmTarball, '-C', staging]);
    const packageDir = join(staging, 'package');
    const manifestPath = join(packageDir, 'package.json');
    writeFileSync(manifestPath, bundleManifest(readFileSync(manifestPath, 'utf8')));
    run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], packageDir);
    const removed = pruneProviderFiles(packageDir);
    rmSync(join(packageDir, 'package-lock.json'), { force: true });
    if (!removed.length) console.warn('warning: no onnxruntime provider libraries were present; the host may have installed a CPU-only build');

    // The native binding must still load after the provider files are gone.
    runOut('node', ['-e', "require('onnxruntime-node')"], packageDir);

    mkdirSync(packDir, { recursive: true });
    run('npm', ['pack', '--pack-destination', packDir], packageDir);
    const packed = join(packDir, npmName);
    if (!existsSync(packed)) throw new Error(`npm pack did not create ${packed}`);
    renameSync(packed, bundledTarball);

    const verified = verifyBundle(bundledTarball, version);
    const npmSize = statSync(npmTarball).size;
    return {
      version,
      npm: { path: npmTarball, size: npmSize, sha256: sha256(npmTarball) },
      bundled: { path: bundledTarball, ...verified, sha256: sha256(bundledTarball), pruned: removed.length },
    };
  } catch (e) {
    keepWork = true;
    throw e;
  } finally {
    if (!keepWork) rmSync(work, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--verify') {
    if (!args[1]) {
      console.error('usage: node scripts/build-release-assets.mjs --verify <vuldin-yapa-X.Y.Z-dsh.tgz>');
      process.exit(2);
    }
    const r = verifyBundle(resolve(args[1]));
    console.log(`OK  ${basename(args[1])}: ${formatMb(r.size)}, version ${r.version}, no GPU providers`);
    return;
  }
  const version = args[0] ?? packageVersion();
  const outDir = args[1] ? resolve(args[1]) : join(ROOT, '.cache/release-assets', version);
  const r = buildReleaseAssets({ version, outDir });
  console.log(`\nRelease assets for ${r.version}:`);
  console.log(`  ${r.npm.path}  ${formatMb(r.npm.size)}  sha256 ${r.npm.sha256}`);
  console.log(`  ${r.bundled.path}  ${formatMb(r.bundled.size)}  sha256 ${r.bundled.sha256}  (${r.bundled.pruned} provider lib(s) pruned)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (e) {
    console.error(`release asset build failed: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
