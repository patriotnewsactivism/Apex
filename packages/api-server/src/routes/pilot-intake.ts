import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { db } from '@workspace/db';
import { sql } from 'drizzle-orm';
import { pilotIntakeRateLimit, sendOperatorAlert, validatePilotApplication } from '@workspace/core';
import { pilotPaymentLinkBase, pilotPaymentLinkFor } from '../pilot-payment-link.js';

// Pilot application intake (Manual Phase 1). Public POST records the
// application for guided onboarding / sales handoff; it sends nothing to the
// applicant. A new (not duplicate) application alerts the operator: the desk
// badge on Pilot applications, plus a fixed-wording text and email to the
// operator's own allowlisted number and address (APEX_OPERATOR_ALERT_DESTINATIONS,
// see "Operator alerts" in send-safeguard.ts). The alert carries no applicant
// text and never delays or fails the applicant's request. Admin GET lists
// applications behind requireAdminAuth (mounted after the gate in index.ts).

/** Fire and forget: the applicant's response never waits on the alert. */
function notifyOperatorOfPilotApplication(): void {
  void sendOperatorAlert('pilot_application').catch((error: unknown) => {
    console.warn('[pilot-intake] operator alert failed:', error instanceof Error ? error.message : String(error));
  });
}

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
    if (rows.length > 0) notifyOperatorOfPilotApplication();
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
    // With APEX_PILOT_PAYMENT_LINK set, each application carries its own copy
    // of the Stripe payment link for the operator to send after the fit call.
    const paymentLink = pilotPaymentLinkBase();
    const applications = Array.from(result as Iterable<Record<string, unknown>>).map((row) => (
      paymentLink
        ? { ...row, payment_link: pilotPaymentLinkFor(paymentLink, { id: String(row.id ?? ''), email: String(row.email ?? '') }) }
        : row
    ));
    return res.json({ applications, paymentLinkConfigured: paymentLink !== null });
  });

  // Operator triage. Status only: this sends nothing to the applicant.
  router.patch('/applications/:id', async (req, res) => {
    const status = String(req.body?.status ?? '');
    if (!PILOT_APPLICATION_STATUSES.includes(status as PilotApplicationStatus)) {
      return res.status(400).json({ error: `status must be one of ${PILOT_APPLICATION_STATUSES.join(', ')}` });
    }
    const result = await db.execute(sql`
      UPDATE pilot_applications SET status = ${status}, updated_at = now()
      WHERE id = ${String(req.params.id)}
      RETURNING id, status
    `);
    const rows = Array.from(result as Iterable<{ id: string; status: string }>);
    if (rows.length === 0) return res.status(404).json({ error: 'Application not found' });
    return res.json({ application: rows[0] });
  });

  return router;
}

export const PILOT_APPLICATION_STATUSES = ['new', 'reviewing', 'contacted', 'accepted', 'declined'] as const;
export type PilotApplicationStatus = (typeof PILOT_APPLICATION_STATUSES)[number];
