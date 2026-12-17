import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, setConfig, resetConfig } from '../config.js';
import { recordImpact, setImpactContext } from './ledger.js';
import {
  buildImpactDigest, buildImpactReport, renderImpactDigestMarkdown, renderImpactDigestText,
  shareableImpactReport,
} from './index.js';

describe('impact digest', () => {
  it('compares equal windows, flags regressions, groups by version and host, and suggests human-approved tuning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-digest-'));
    const previousStart = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
    const currentStart = previousStart + 7 * 86_400;
    const until = currentStart + 7 * 86_400;
    setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
    try {
      setImpactContext({ host: 'dsh', version: '1.0.0' });
      recordImpact({ kind: 'session.usage', session: 'prev', tokens: { input: 1000 } }, previousStart);
      recordImpact({ kind: 'session.usage', session: 'prev', tokens: { input: 1000 } }, previousStart + 300);
      recordImpact({ kind: 'context.injected', session: 'prev', form: 'recall', chars: 234, hits: 4 }, previousStart + 1);
      recordImpact({ kind: 'memory.reused', session: 'prev', collection: 'c', hits: 1, chars: 100, tokens_est: 43, via: 'id' }, previousStart + 2);
      recordImpact({ kind: 'memory.created', collection: 'c', source: 'capture' }, previousStart + 3);
      recordImpact({ kind: 'task.closed', collection: 'c', resolution: 'done', source: 'agent' }, previousStart + 4);

      setImpactContext({ host: 'claude-code', version: '2.0.0' });
      recordImpact({ kind: 'session.usage', session: 'cur', tokens: { input: 1000 } }, currentStart);
      recordImpact({ kind: 'session.usage', session: 'cur', tokens: { input: 1000 } }, currentStart + 300);
      recordImpact({ kind: 'context.injected', session: 'cur', form: 'recall', chars: 468, hits: 4 }, currentStart + 1);

      const digest = buildImpactDigest({ since: currentStart, until, dir, now: until });
      expect(digest.window).toMatchObject({
        since: currentStart, until, previous_since: previousStart, previous_until: currentStart,
      });
      expect(digest.current).toMatchObject({
        tokens_equivalents: 2000, model_calls: 2, yapa_context_tokens_est: 200,
        reused_hits: 0, hits_shown: 4, recall_reuse_rate_est: 0,
        capture_memories: 0, tasks_closed: 0,
      });
      expect(digest.current.cost_share_est).toBeCloseTo(0.1, 10);
      expect(digest.previous).toMatchObject({
        tokens_equivalents: 2000, model_calls: 2, yapa_context_tokens_est: 100,
        reused_hits: 1, hits_shown: 4, recall_reuse_rate_est: 0.25,
        capture_memories: 1, tasks_closed: 1,
      });
      expect(digest.previous.cost_share_est).toBeCloseTo(0.05, 10);
      expect(digest.trends.cost_share).toMatchObject({ current: 0.1, previous: 0.05, regression: true, higher_is_better: false });
      expect(digest.trends.recall_reuse_rate).toMatchObject({ current: 0, previous: 0.25, regression: true, higher_is_better: true });
      expect(digest.trends.capture_yield_per_active_hour.regression).toBe(true);
      expect(digest.trends.task_closure_per_active_hour.regression).toBe(true);
      expect(digest.regressions.sort()).toEqual([
        'capture_yield_per_active_hour', 'cost_share', 'recall_reuse_rate', 'task_closure_per_active_hour',
      ]);
      expect(digest.recommendations).toHaveLength(4);
      expect(digest.recommendations.every(r => /approval/i.test(r))).toBe(true);
      expect(digest.requires_human_approval).toBe(true);
      expect(digest.by_version['1.0.0'].previous).toMatchObject({ calls: 2, tokens_equivalents: 2000, reused_hits: 1, memories_created: 1, tasks_closed: 1 });
      expect(digest.by_version['2.0.0'].current).toMatchObject({ calls: 2, tokens_equivalents: 2000, yapa_context_tokens_est: 200, reused_hits: 0 });
      expect(digest.by_host['dsh'].previous.tasks_closed).toBe(1);
      expect(digest.by_host['claude-code'].current.yapa_context_tokens_est).toBe(200);

      recordImpact({ kind: 'session.usage', session: 'edge', tokens: { input: 9999 } }, until);
      const edge = buildImpactDigest({ since: currentStart, until, dir, now: until });
      expect(edge.current.model_calls).toBe(2);
      expect(edge.previous.model_calls).toBe(2);

      const text = renderImpactDigestText(digest);
      expect(text).toContain('YAPA impact digest');
      expect(text).toContain('[REGRESSION]');
      expect(text).toContain('human approval required');
      const md = renderImpactDigestMarkdown(digest);
      expect(md).toContain('# YAPA impact digest:');
      expect(md).toContain('| Metric | Previous | Current | Change | Regression |');
      expect(md).toContain('## By YAPA version');
      expect(md).toContain('## By host');
    } finally {
      setImpactContext(undefined);
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags nothing when the current window does not worsen, and strips the ledger path from exports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-digest-clean-'));
    const since = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
    const until = since + 7 * 86_400;
    setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
    try {
      setImpactContext({ host: 'dsh', version: '1.0.0' });
      recordImpact({ kind: 'memory.created', collection: 'c', source: 'capture' }, since + 10);
      recordImpact({ kind: 'task.closed', collection: 'c', resolution: 'done', source: 'agent' }, since + 20);
      const digest = buildImpactDigest({ since, until, dir, now: until });
      expect(digest.regressions).toEqual([]);
      expect(digest.recommendations[0]).toContain('No metric crossed');
      expect(digest.requires_human_approval).toBe(true);
      const report = buildImpactReport({ since, until, dir, now: until });
      const shared = shareableImpactReport(report);
      expect(shared).not.toHaveProperty('ledger_dir');
      expect(JSON.stringify(shared)).not.toContain(dir);
    } finally {
      setImpactContext(undefined);
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
