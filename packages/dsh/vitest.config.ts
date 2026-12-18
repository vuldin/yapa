import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Most suites open the local store, whose first write loads the MiniLM
    // embedder (ONNX) in that test file's worker. With one worker per core
    // (22 here) every file initializes it at once and the CPU is badly
    // oversubscribed: first tests took 3-7 s and timed out at vitest's 5 s
    // default, with later tests in the same file then failing on the state
    // the timed-out test left behind (vuldin-873). Four workers finish the
    // suite in the same wall time (about 20 s) without the contention.
    maxWorkers: 4,
    // A cold model cache (first run on a machine) downloads the model, as in
    // core and mcp.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
