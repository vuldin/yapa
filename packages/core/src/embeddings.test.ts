import { describe, it, expect, vi, afterEach } from 'vitest';

const embed = vi.hoisted(() => vi.fn<(text: string) => Promise<number[]>>());
vi.mock('./local-embedder', () => ({
  createLocalEmbedder: () => ({ embed, warm: async () => undefined }),
}));

import { generateEmbedding, generateEmbeddingsBatch, clearEmbeddingMemo } from './embeddings.js';

afterEach(() => {
  embed.mockReset();
  clearEmbeddingMemo();
});

describe('generateEmbedding memo', () => {
  it('embeds a repeated query once (cross-collection search hits every collection)', async () => {
    embed.mockImplementation(async () => [0.6, 0.8]);

    const results = await Promise.all(Array.from({ length: 45 }, () => generateEmbedding('same query')));
    expect(results.every(r => r[0] === 0.6)).toBe(true);
    expect(embed).toHaveBeenCalledTimes(1);

    await generateEmbedding('different query');
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it('does not cache failures', async () => {
    embed
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([1, 0]);
    await expect(generateEmbedding('flaky')).rejects.toThrow();
    expect(await generateEmbedding('flaky')).toEqual([1, 0]);
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it('batch embeddings share the memo with single-text calls', async () => {
    embed.mockImplementation(async text => [text.length, 0]);
    expect(await generateEmbeddingsBatch(['a', 'a', 'bb'])).toEqual([[1, 0], [1, 0], [2, 0]]);
    expect(embed).toHaveBeenCalledTimes(2);
    expect(await generateEmbedding('a')).toEqual([1, 0]);
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it('returns the same vector for a text through batch and single paths', async () => {
    embed.mockImplementation(async text => [text.length, text.charCodeAt(0), 0.5]);

    const [batched] = await generateEmbeddingsBatch(['alpha']);
    expect(embed).toHaveBeenCalledTimes(1);

    clearEmbeddingMemo();
    const single = await generateEmbedding('alpha');
    expect(embed).toHaveBeenCalledTimes(2);
    expect(single).toEqual(batched);
  });

  it('retries concurrent batches after a failed embed', async () => {
    embed.mockRejectedValue(new Error('model load failed'));
    const results = await Promise.allSettled([
      generateEmbeddingsBatch(['a', 'b']),
      generateEmbeddingsBatch(['c', 'd']),
    ]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(embed).toHaveBeenCalledTimes(4);

    embed.mockImplementation(async text => [text.length, 0]);
    expect(await generateEmbeddingsBatch(['a', 'b'])).toEqual([[1, 0], [1, 0]]);
    expect(embed).toHaveBeenCalledTimes(6);
  });
});
