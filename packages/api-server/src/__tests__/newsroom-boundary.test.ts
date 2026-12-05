import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Manual Phase 0 — newsroom owner-private boundary.
 *
 * There is no commercial/non-owner account type in APEX today: the only
 * credentials are the owner admin token and three scoped non-owner tokens
 * (outcome ingest, Vapi SMS, lead import), each valid for exactly one
 * route. These tests prove that unauthenticated requests and every
 * non-owner credential are denied on private newsroom endpoints and on
 * the webinar seam that writes into newsroom assets, while the owner
 * credential passes. Source assertions pin the mount order so a future
 * commercial workspace cannot silently inherit the newsroom.
 */

// Same-length dummy credentials so denial is by credential kind, not length.
const ADMIN = 'owner-admin-token-00000001';
const OUTCOME = 'outcome-ingest-token-00001';
const VAPI = 'vapi-sms-token-00000000001';
const LEAD = 'lead-import-token-00000001';
process.env.APEX_ADMIN_TOKEN = ADMIN;
process.env.APEX_OUTCOME_INGEST_TOKEN = OUTCOME;
process.env.APEX_VAPI_SMS_TOKEN = VAPI;
process.env.APEX_LEAD_IMPORT_TOKEN = LEAD;

const { requireAdminAuth, requireOwnerPrivate } = await import('../middleware/auth.js');

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(here, rel), 'utf8');

let server: http.Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Mirror production mounting: public webinar surface first, then the
  // admin gate, then owner-private newsroom + webinar admin seams.
  app.post('/api/webinar/public/:slug/join', (_req, res) => res.json({ ok: true }));
  app.use('/api', requireAdminAuth);
  app.get('/api/newsroom', requireOwnerPrivate, (_req, res) => res.json({ stories: [] }));
  app.post('/api/newsroom/stories', requireOwnerPrivate, (_req, res) => res.json({ ok: true }));
  app.get('/api/newsroom/hub', requireOwnerPrivate, (_req, res) => res.json({ ok: true }));
  app.post('/api/webinar/admin/:id/followup-enroll', requireOwnerPrivate, (_req, res) =>
    res.json({ ok: true }),
  );
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, token?: string): Promise<number> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  await res.text();
  return res.status;
}

const PRIVATE: Array<[string, string]> = [
  ['GET', '/api/newsroom'],
  ['POST', '/api/newsroom/stories'],
  ['GET', '/api/newsroom/hub'],
  ['POST', '/api/webinar/admin/session-1/followup-enroll'],
];

describe('newsroom owner-private boundary', () => {
  it('denies direct unauthenticated requests to private newsroom endpoints', async () => {
    for (const [method, path] of PRIVATE) {
      expect(await call(method, path), `${method} ${path}`).toBe(401);
    }
  });

  it('denies every non-owner (scoped/commercial-style) credential', async () => {
    for (const token of [OUTCOME, VAPI, LEAD, 'some-commercial-workspace-token']) {
      for (const [method, path] of PRIVATE) {
        const status = await call(method, path, token);
        expect([401, 403], `${method} ${path}`).toContain(status);
      }
    }
  });

  it('owner-private guard alone denies a tagged non-admin auth kind with 403', async () => {
    // Simulate a future commercial workspace credential that passed an
    // earlier gate: requireOwnerPrivate must still refuse it.
    const app = express();
    app.use((req, _res, next) => {
      (req as express.Request & { apexAuthKind?: string }).apexAuthKind = 'outcome_ingest';
      next();
    });
    app.get('/api/newsroom', requireOwnerPrivate, (_req, res) => res.json({ stories: [] }));
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/api/newsroom`);
    expect(res.status).toBe(403);
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  it('allows the owner admin credential', async () => {
    for (const [method, path] of PRIVATE) {
      expect(await call(method, path, ADMIN), `${method} ${path}`).toBe(200);
    }
  });

  it('pins production mount order: newsroom behind admin gate + owner guard', () => {
    const index = src('../index.ts');
    const publicWebinar = index.indexOf("app.use('/api/webinar/public'");
    const adminGate = index.indexOf("app.use('/api', requireAdminAuth)");
    const newsroom = index.indexOf("app.use('/api/newsroom', requireOwnerPrivate");
    expect(publicWebinar).toBeGreaterThan(-1);
    expect(adminGate).toBeGreaterThan(publicWebinar);
    expect(newsroom).toBeGreaterThan(adminGate);
    // No second, unguarded newsroom mount.
    expect(index.match(/\/api\/newsroom/g)).toHaveLength(1);
  });

  it('public webinar surface carries no newsroom assets; follow-up seam is owner-guarded', () => {
    const webinars = src('../routes/webinars.ts');
    const publicRouter = webinars.slice(
      webinars.indexOf('createPublicWebinarRouter'),
      webinars.indexOf('createWebinarAdminRouter'),
    );
    expect(publicRouter.toLowerCase()).not.toContain('newsroom');
    expect(webinars).toContain("router.post('/:id/followup-enroll', requireOwnerPrivate");
  });

  it('public landing exposes no newsroom navigation or copy', () => {
    const landing = readFileSync(
      join(here, '../../../dashboard/src/components/PublicLanding.tsx'),
      'utf8',
    );
    expect(landing.toLowerCase()).not.toContain('newsroom');
  });
});
