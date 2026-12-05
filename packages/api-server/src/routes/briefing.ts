/**
 * APEX Briefing routes. Mounted behind requireAdminAuth (see index.ts).
 * Read-only; counters and records share one predicate builder in core, so
 * a counter always reconciles to its drill-down total.
 */
import { Router } from 'express';
import {
  BRIEFING_RECORD_KINDS,
  briefingRecordsReport,
  briefingReport,
  type BriefingDrill,
  type BriefingRange,
  type BriefingRecordKind,
} from '@workspace/core';

function parseRange(value: unknown): BriefingRange | null {
  if (value === undefined || value === 'today') return 'today';
  if (value === 'week') return 'week';
  return null;
}

export function createBriefingRouter(): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const range = parseRange(req.query.range);
    if (!range) {
      res.status(400).json({ error: "range must be 'today' or 'week'" });
      return;
    }
    try {
      res.json(await briefingReport(range));
    } catch (err) {
      console.error('[briefing] report failed:', err instanceof Error ? err.message : String(err));
      res.status(503).json({ error: 'Data unavailable' });
    }
  });

  router.get('/records', async (req, res) => {
    const range = parseRange(req.query.range);
    const kind = req.query.kind as BriefingRecordKind | undefined;
    if (!range || !kind || !BRIEFING_RECORD_KINDS.includes(kind)) {
      res.status(400).json({ error: 'range and a valid kind are required' });
      return;
    }
    const drill: BriefingDrill = { kind };
    if (typeof req.query.city === 'string') drill.city = req.query.city;
    if (typeof req.query.source === 'string') drill.source = req.query.source;
    if (typeof req.query.disposition === 'string') drill.disposition = req.query.disposition;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    try {
      res.json(await briefingRecordsReport(range, drill, limit, offset));
    } catch (err) {
      console.error('[briefing] records failed:', err instanceof Error ? err.message : String(err));
      res.status(503).json({ error: 'Data unavailable' });
    }
  });

  return router;
}
