/**
 * Conservative recall-reuse detection (docs/impact.md): a recalled hit counts
 * as visibly used when later assistant text or a tool call names its id, or
 * shares at least three long, non-generic words with its shown preview. This
 * is a proxy for saved re-discovery, not proof of a benefit.
 */
import { CHARS_PER_TOKEN } from '../impact/ledger.js';

export const REUSE_WORD_MIN_LENGTH = 6;
export const REUSE_WORD_COUNT = 3;

/** Common words do not count as evidence that a specific memory was used. */
const REUSE_STOPWORDS = new Set([
  'about', 'above', 'after', 'again', 'against', 'almost', 'already', 'always', 'among', 'another',
  'because', 'before', 'being', 'below', 'between', 'cannot', 'could', 'during', 'either', 'every',
  'first', 'found', 'from', 'further', 'having', 'here', 'into', 'itself', 'least', 'less', 'many',
  'might', 'more', 'most', 'much', 'must', 'never', 'often', 'only', 'other', 'over', 'same',
  'should', 'since', 'some', 'still', 'such', 'than', 'that', 'their', 'them', 'then', 'there',
  'these', 'they', 'this', 'those', 'through', 'under', 'until', 'upon', 'very', 'want', 'were',
  'what', 'when', 'where', 'which', 'while', 'will', 'with', 'within', 'without', 'would', 'your',
  'yours', 'using', 'used', 'make', 'made', 'more', 'need', 'needs', 'work', 'works', 'task', 'tasks',
]);

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9_-]+/g) ?? [])
    .filter(w => w.length >= REUSE_WORD_MIN_LENGTH && !REUSE_STOPWORDS.has(w));
}

export function recallReuseWords(preview: string): string[] {
  return [...new Set(words(preview))];
}

/** How `text` visibly reuses a recalled hit: its id or shared preview words. */
export function recallReuseMatch(id: string, previewWords: readonly string[], text: string): 'id' | 'preview' | undefined {
  if (!text) return undefined;
  if (id && text.includes(id)) return 'id';
  const present = new Set(words(text));
  let shared = 0;
  for (const word of previewWords) {
    if (present.has(word)) shared += 1;
    if (shared >= REUSE_WORD_COUNT) return 'preview';
  }
  return undefined;
}

export interface RecallReuseHit {
  id: string;
  /** Active collection at injection time. */
  collection: string;
  /** Characters of the recalled memory's text (not stored in the event). */
  chars: number;
  tokens_est: number;
  /** Long preview words used for the conservative match. */
  words: string[];
}

export function makeRecallReuseHit(
  hit: { id: string; content: string },
  collection: string,
  preview: string,
): RecallReuseHit {
  const chars = hit.content.length;
  return {
    id: hit.id,
    collection,
    chars,
    tokens_est: Math.round(chars / CHARS_PER_TOKEN),
    words: recallReuseWords(preview),
  };
}
