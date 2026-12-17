import { afterEach, describe, expect, it, vi } from 'vitest';

const pipeline = vi.hoisted(() => vi.fn());
vi.mock('@huggingface/transformers', () => ({ pipeline, env: {} }));

import { createLocalEmbedder } from './local-embedder.js';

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
});

describe('createLocalEmbedder load lifecycle', () => {
  it('retries the model load after a failed load through embed and warm', async () => {
    const extractor = extractorFor();
    pipeline
      .mockRejectedValueOnce(new Error('model load failed'))
      .mockResolvedValueOnce(extractor);
    const first = createLocalEmbedder();

    await expect(first.embed('first')).rejects.toThrow('model load failed');
    expect(pipeline).toHaveBeenCalledTimes(1);
    await expect(first.warm()).resolves.toBeUndefined();
    expect(pipeline).toHaveBeenCalledTimes(2);

    pipeline.mockReset();
    pipeline
      .mockRejectedValueOnce(new Error('warm load failed'))
      .mockResolvedValueOnce(extractor);
    const second = createLocalEmbedder();

    await expect(second.warm()).rejects.toThrow('warm load failed');
    expect(pipeline).toHaveBeenCalledTimes(1);
    await expect(second.embed('second')).resolves.toEqual(vectorFor('second'));
    expect(pipeline).toHaveBeenCalledTimes(2);
  });

  it('reuses a successfully loaded model after a later inference failure', async () => {
    const extractor = vi.fn()
      .mockRejectedValueOnce(new Error('inference failed'))
      .mockResolvedValueOnce({ data: vectorFor('second') });
    pipeline.mockResolvedValueOnce(extractor);
    const embedder = createLocalEmbedder();

    await expect(embedder.embed('first')).rejects.toThrow('inference failed');
    expect(pipeline).toHaveBeenCalledTimes(1);
    await expect(embedder.embed('second')).resolves.toEqual(vectorFor('second'));
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(extractor).toHaveBeenCalledTimes(2);
  });
});
