import { db } from '../../db';
import { businessAccounts, topscholarPlanIds } from '@shared/schema';
import { and, eq } from 'drizzle-orm';
import { getTopscholarConfig } from './config';
import { ingestPlanIds } from './ingestionService';

/**
 * Scheduled plan-ID auto-sync. Mirrors the embed-job poller pattern: a single
 * in-process timer that, on each tick, finds TopScholar accounts whose auto-sync
 * is enabled and whose interval has elapsed, then re-ingests their saved
 * (enabled) Plan IDs using the account's configured sync mode.
 *
 * Idempotent: a re-entrancy guard prevents overlapping ticks, and each account's
 * `topscholarLastAutoSyncAt` is stamped before its ingest runs so a long run
 * doesn't get re-triggered by the next tick.
 */

let running = false;

async function runDueAccounts(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const accounts = await db
      .select()
      .from(businessAccounts)
      .where(eq(businessAccounts.topscholarAutoSyncEnabled, 'true'));

    const now = Date.now();
    for (const account of accounts) {
      const cfg = getTopscholarConfig(account);
      // Hard tenant gate + feature flags. cfg already folds in the single-tenant
      // gate, so a stray flag on another account can never activate here.
      if (!cfg.ragEnabled || !cfg.autoSyncEnabled) continue;
      if (!account.openaiApiKey) continue;

      const last = account.topscholarLastAutoSyncAt ? new Date(account.topscholarLastAutoSyncAt).getTime() : 0;
      const dueAt = last + cfg.syncIntervalMinutes * 60_000;
      if (last && now < dueAt) continue;

      const saved = await db
        .select({ planId: topscholarPlanIds.planId })
        .from(topscholarPlanIds)
        .where(and(eq(topscholarPlanIds.businessAccountId, account.id), eq(topscholarPlanIds.enabled, 'true')));
      const planIds = saved.map((s) => s.planId);
      if (planIds.length === 0) continue;

      // Stamp the run time up front so the next tick won't double-trigger while
      // this (potentially long) ingest is in flight.
      await db
        .update(businessAccounts)
        .set({ topscholarLastAutoSyncAt: new Date(), updatedAt: new Date() })
        .where(eq(businessAccounts.id, account.id));

      try {
        console.log(`[TopScholar AutoSync] account=${account.id} syncing ${planIds.length} plan(s) mode=${cfg.syncMode}`);
        const results = await ingestPlanIds({ businessAccountId: account.id, planIds, cfg, mode: cfg.syncMode });
        const failed = results.filter((r) => r.status === 'failed').length;
        console.log(`[TopScholar AutoSync] account=${account.id} done — ${results.length} result(s), ${failed} failed`);
      } catch (err: any) {
        console.error(`[TopScholar AutoSync] account=${account.id} failed:`, err?.message || err);
      }
    }
  } finally {
    running = false;
  }
}

let interval: NodeJS.Timeout | null = null;

/** Starts the periodic auto-sync worker (idempotent). Default tick: every 5 min. */
export function startTopscholarAutoSyncWorker(intervalMs = 5 * 60_000): void {
  if (interval) return;
  setTimeout(() => {
    runDueAccounts().catch((e) => console.error('[TopScholar AutoSync] initial run failed:', e));
  }, 15000);
  interval = setInterval(() => {
    runDueAccounts().catch((e) => console.error('[TopScholar AutoSync] tick failed:', e));
  }, intervalMs);
  console.log(`[TopScholar AutoSync] started (every ${Math.round(intervalMs / 60000)}m)`);
}
