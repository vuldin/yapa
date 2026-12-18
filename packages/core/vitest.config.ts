import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Keep module-level state (the embedder memo and its pipeline mock) per
    // test file: a shared-context pool would leak it between embeddings tests
    // and break the call-count isolation assertions.
    isolate: true,
    pool: 'forks',
    // Suites over the local store load the MiniLM embedder; the first load
    // (model download/ONNX init) can exceed vitest's defaults on a cold cache,
    // and suites that seed the store in beforeAll pay it in the hook.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
