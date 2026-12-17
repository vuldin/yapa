import { describe, it, expect, vi, afterEach } from 'vitest';

const pipeline = vi.hoisted(() => vi.fn());
vi.mock('@huggingface/transformers', () => ({ pipeline, env: {} }));

import { generateEmbedding, generateEmbeddingsBatch, clearEmbeddingMemo } from './embeddings.js';

function vectorFor(text: string): number[] {
  let sum = 0;
  for (const ch of text) sum += ch.charCodeAt(0);
  return [text.length, sum, 0.5];
}

function extractorFor() {
  return vi.fn(async (text: string) => ({ data: vectorFor(text) }));
}

afterEach(() => {
  pipeline.mockReset();
  clearEmbeddingMemo();
});

describe('generateEmbeddingsBatch concurrency', () => {
  it('recovers from concurrent failed model loads and matches single-text vectors', async () => {
    const extractor = extractorFor();
    pipeline
      .mockRejectedValueOnce(new Error('model load failed'))
      .mockResolvedValueOnce(extractor);

    const results = await Promise.allSettled([
      generateEmbeddingsBatch(['alpha', 'shared']),
      generateEmbeddingsBatch(['beta', 'shared']),
      generateEmbeddingsBatch(['gamma', 'shared']),
    ]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(Error);
        expect((result.reason as Error).message).toBe('model load failed');
      }
    }
    // One shared load attempt failed; pipe.catch reset it for the retry.
    expect(pipeline).toHaveBeenCalledTimes(1);

    const batches = await Promise.all([
      generateEmbeddingsBatch(['alpha', 'shared']),
      generateEmbeddingsBatch(['beta', 'shared']),
    ]);
    expect(pipeline).toHaveBeenCalledTimes(2);
    expect(batches[0]).toEqual([vectorFor('alpha'), vectorFor('shared')]);
    expect(batches[1]).toEqual([vectorFor('beta'), vectorFor('shared')]);
    expect(batches[0][1]).toEqual(batches[1][1]);

    // Same text yields the same vector through batch and single paths even
    // when the memo does not connect them.
    clearEmbeddingMemo();
    const single = await generateEmbedding('alpha');
    expect(single).toEqual(batches[0][0]);
    expect(pipeline).toHaveBeenCalledTimes(2);
  });
});
