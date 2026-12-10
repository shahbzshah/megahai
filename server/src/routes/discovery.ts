import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import {
  listUnreadDiscoveryNotifications,
  markDiscoveryNotificationsRead,
} from '../services/model-discovery-notifications.js';
import {
  lastProviderDiscoveryRun,
  runProviderModelDiscovery,
} from '../services/provider-model-discovery.js';

export const discoveryRouter = Router();

const readBodySchema = z.object({
  ids: z.array(z.number().int().positive()).max(500).optional(),
}).strict();

/** Unread "new models" for the dashboard banner, newest first. */
discoveryRouter.get('/notifications', (_req, res) => {
  res.json({ notifications: listUnreadDiscoveryNotifications(getDb()) });
});

/** Mark notifications read: every unread row when `ids` is omitted (the
 *  banner's View/Dismiss), or only the listed ids. */
discoveryRouter.post('/notifications/read', (req, res) => {
  const parsed = readBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid request body' } });
    return;
  }
  res.json({ markedRead: markDiscoveryNotificationsRead(getDb(), parsed.data.ids) });
});

/** Last scheduled/manual run, for the Models page "last checked" note. */
discoveryRouter.get('/status', (_req, res) => {
  res.json({ lastRun: lastProviderDiscoveryRun(getDb()) });
});

// One manual run in flight at a time: a second POST while the first is
// still asking providers gets a 409 instead of a duplicate pass.
let manualRun: Promise<unknown> | null = null;

/** Manual "discover now" pass over every keyed provider. */
discoveryRouter.post('/run', (_req, res) => {
  if (manualRun) {
    res.status(409).json({ error: { message: 'A discovery run is already in progress' } });
    return;
  }
  manualRun = runProviderModelDiscovery(getDb())
    .then(result => {
      res.json(result);
    })
    .catch((err: unknown) => {
      res.status(502).json({ error: { message: (err as Error)?.message ?? 'Discovery run failed' } });
    })
    .finally(() => {
      manualRun = null;
    });
});
