import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bundleManifest, providerEntries, pruneProviderFiles } from './build-release-assets.mjs';

test('pruneProviderFiles removes only onnxruntime GPU provider libraries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-release-assets-'));
  try {
    const keep = join(dir, 'node_modules/onnxruntime-node/bin/napi-v6/linux/x64');
    mkdirSync(keep, { recursive: true });
    writeFileSync(join(keep, 'libonnxruntime.so.1'), 'cpu');
    writeFileSync(join(keep, 'onnxruntime_binding.node'), 'binding');
    writeFileSync(join(keep, 'libonnxruntime_providers_cuda.so'), 'gpu');
    writeFileSync(join(keep, 'libonnxruntime_providers_tensorrt.so'), 'gpu');
    writeFileSync(join(keep, 'libonnxruntime_providers_shared.so'), 'gpu');

    const removed = pruneProviderFiles(dir);

    assert.equal(removed.length, 3);
    assert.equal(existsSync(join(keep, 'libonnxruntime.so.1')), true);
    assert.equal(existsSync(join(keep, 'onnxruntime_binding.node')), true);
    assert.equal(existsSync(join(keep, 'libonnxruntime_providers_cuda.so')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('providerEntries detects a leaked provider library in a tar listing', () => {
  assert.deepEqual(providerEntries('package/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1\n'), []);
  assert.deepEqual(
    providerEntries('package/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so\n'),
    ['package/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so'],
  );
});

test('bundleManifest strips devDependencies and declares the bundled runtime deps', () => {
  const p = JSON.parse(bundleManifest(JSON.stringify({
    name: '@vuldin/yapa',
    version: '1.23.0',
    dependencies: { '@huggingface/transformers': '^4.3.1', pg: '^8.23.1' },
    devDependencies: { '@yapa/core': '*' },
  })));
  assert.equal(p.devDependencies, undefined);
  assert.deepEqual(p.bundledDependencies, ['@huggingface/transformers', 'pg']);
});
