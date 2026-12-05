import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { db } from '@workspace/db';
import { sql } from 'drizzle-orm';
import { pilotIntakeRateLimit, validatePilotApplication } from '@workspace/core';

// Pilot application intake (Manual Phase 1). Public POST records the
// application for guided onboarding / sales handoff; it sends no email,
// invite, or outreach. Admin GET lists applications behind requireAdminAuth
// (mounted after the gate in index.ts). Pilot terms stay CONFIRM-TERMS
// gated in the landing copy; nothing here quotes them.

const attempts = new Map<string, number[]>();

export function createPilotIntakePublicRouter() {
  const router = Router();

  router.post('/apply', async (req, res) => {
    const ip = String(req.ip ?? 'unknown').slice(0, 64);
    if (!pilotIntakeRateLimit(attempts, ip)) {
      return res.status(429).json({ error: 'Too many applications from this address; try again later.' });
    }
    const result = validatePilotApplication(req.body ?? {});
    if (!result.ok) {
      // Honeypot: answer like success, record nothing.
      if (result.spam) return res.status(201).json({ ok: true, recorded: false });
      return res.status(400).json({ error: 'Application incomplete', errors: result.errors });
    }
    const app = result.application;
    const id = randomUUID();
    // Idempotent on dedupe key: resubmitting the same application returns
    // the existing record instead of creating a duplicate handoff.
    const inserted = await db.execute(sql`
      INSERT INTO pilot_applications (id, sell, reach, qualified, email, status, dedupe_key)
      VALUES (${id}, ${app.sell}, ${app.reach}, ${app.qualified}, ${app.email}, ${app.status}, ${app.dedupeKey})
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id
    `);
    const rows = Array.from(inserted as Iterable<{ id: string }>);
    return res.status(rows.length > 0 ? 201 : 200).json({
      ok: true,
      recorded: true,
      duplicate: rows.length === 0,
      note: 'Application recorded for review. No email or invite has been sent.',
    });
  });

  return router;
}

export function createPilotIntakeAdminRouter() {
  const router = Router();

  router.get('/applications', async (_req, res) => {
    const result = await db.execute(sql`
      SELECT id, sell, reach, qualified, email, status, created_at
      FROM pilot_applications ORDER BY created_at DESC LIMIT 200
    `);
    return res.json({ applications: Array.from(result as Iterable<Record<string, unknown>>) });
  });

  return router;
}
