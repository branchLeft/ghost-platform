import express, { type Express } from 'express';
import type { DescriptorTargetStore } from './descriptorTargets.js';
import type { WaitSnapshot } from './sweegoWaits.js';
import type { AccountCapState } from './sweegoUsage.js';

/**
 * Unauthenticated, like every other service here's /healthz: a gauge for
 * ops1's own process supervision, nothing a compromised container could
 * act on. Never the drain port of any host this collector reaches into --
 * that credential lives only in the outbound client, never answered here.
 */
export function createApp(
  store: DescriptorTargetStore,
  sweegoWaiting?: () => WaitSnapshot,
  sweegoCap?: () => AccountCapState
): Express {
  const app = express();
  app.disable('x-powered-by');

  app.get('/healthz', (_req, res) => {
    const waiting = sweegoWaiting?.();
    const cap = sweegoCap?.();
    res.status(200).json({
      status: 'ok',
      targetCount: store.targets.length,
      descriptorStale: store.isStale,
      // Present when the collector runs the Sweego queue: how many Sweego
      // customers' mails wait, how old the oldest is, and how many ended as
      // failed after their longest wait. Counts and ages only.
      ...(waiting
        ? {
            sweegoWaiting: {
              count: waiting.count,
              oldestAgeSeconds: Math.floor(waiting.oldestAgeMs / 1000),
              expired: waiting.expired,
            },
          }
        : {}),
      // Present when the collector counts Sweego use: whether the account cap is reached, since
      // when (epoch seconds, or null), and how many messages were sent above it this month.
      ...(cap
        ? {
            sweegoAccountCap: {
              reached: cap.reached,
              sinceEpochSeconds: cap.sinceMs === undefined ? null : Math.floor(cap.sinceMs / 1000),
              sentAboveCap: cap.sentAboveCap,
            },
          }
        : {}),
    });
  });

  return app;
}
