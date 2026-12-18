import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, safeHref } from './markdown.js';

describe('spec markdown reader', () => {
  it('reads spec headings with their authority marker apart from the title', () => {
    const blocks = parseMarkdown('# Title\n\n### SCOPE-2 — Spec silence {authority=human-only}\nBody line one\nline two.\n');
    expect(blocks).toEqual([
      { kind: 'heading', level: 1, children: [{ kind: 'text', text: 'Title' }] },
      { kind: 'heading', level: 3, authority: 'human-only', children: [{ kind: 'text', text: 'SCOPE-2 — Spec silence' }] },
      { kind: 'paragraph', children: [{ kind: 'text', text: 'Body line one line two.' }] },
    ]);
  });

  it('reads lists, quotes, rules and fenced code', () => {
    const blocks = parseMarkdown('- one\n- two\n  continued\n\n1. first\n2. second\n\n> quoted\n\n---\n\n```\n# not a heading\n```');
    expect(blocks.map(block => block.kind)).toEqual(['list', 'list', 'quote', 'rule', 'code']);
    expect(blocks[0]).toMatchObject({ ordered: false, items: [[{ text: 'one' }], [{ text: 'two continued' }]] });
    expect(blocks[1]).toMatchObject({ ordered: true });
    expect(blocks[4]).toEqual({ kind: 'code', text: '# not a heading' });
  });

  it('reads inline code, emphasis and only web links', () => {
    expect(parseInline('a `x_y` **b** *c* [d](https://e.test) [f](javascript:alert(1))')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'code', text: 'x_y' },
      { kind: 'text', text: ' ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'b' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'c' }] },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: 'https://e.test', children: [{ kind: 'text', text: 'd' }] },
      { kind: 'text', text: ' ' },
      { kind: 'text', text: 'f' },
      { kind: 'text', text: ')' },
    ]);
    expect(safeHref('data:text/html,x')).toBeUndefined();
  });

  it('keeps snake_case words as text', () => {
    expect(parseInline('a private_name_here b')).toEqual([{ kind: 'text', text: 'a private_name_here b' }]);
  });
});
