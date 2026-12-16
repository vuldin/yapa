import { getConfig } from './config.js';
import { createLocalEmbedder, type LocalEmbedder } from './local-embedder.js';

// Lazy-loaded in-process embedding pipeline (MiniLM-L6-v2, 384 dims). Created
// on first use so MODEL_CACHE_DIR is read from the config at that point.
let localEmbedder: LocalEmbedder | null = null;

async function embedLocal(text: string): Promise<number[]> {
  if (!localEmbedder) localEmbedder = createLocalEmbedder({ cacheDir: getConfig().MODEL_CACHE_DIR || undefined });
  return localEmbedder.embed(text);
}

// Small memo of recent single-text embeddings (promises, so concurrent callers
// share one computation). A cross-collection search queries every collection
// with the same text; without this each query re-embedded it.
const MEMO_MAX = 64;
const memo = new Map<string, Promise<number[]>>();

/**
 * Generate embedding for a single text.
 */
export function generateEmbedding(text: string): Promise<number[]> {
  const key = text;
  const hit = memo.get(key);
  if (hit) {
    memo.delete(key); // refresh LRU position
    memo.set(key, hit);
    return hit;
  }
  const work = embedLocal(text);
  memo.set(key, work);
  work.catch(() => memo.delete(key)); // never cache failures
  if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
  return work;
}

/** Test hook: drop memoized embeddings. */
export function clearEmbeddingMemo(): void {
  memo.clear();
}

/**
 * Generate embeddings for multiple texts with the in-process MiniLM model.
 */
export async function generateEmbeddingsBatch(texts: string[]): Promise<number[][]> {
  return Promise.all(texts.map(text => generateEmbedding(text)));
}
