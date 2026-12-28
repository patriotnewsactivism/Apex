/**
 * Portfolio webhook, voice-router language checks, and call_transfer gating.
 * No network: fetch is injected. Run:
 *   pnpm --filter @workspace/core exec tsx scripts/verify-portfolio-integration.ts
 */
import { readFileSync } from 'node:fs';
import {
  buildPortfolioWebhookPayload,
  emitPortfolioWebhook,
  portfolioWebhookConfig,
} from '../packages/core/src/portfolio-webhook.ts';
import { providerSupportsLanguage } from '../packages/core/src/revenue-ops/voice-router.ts';
import { callTransferConfigured, listRevenueCallTools } from '../packages/core/src/revenue-ops/call-tools.ts';
import {
  atlasCrmWebhookConfig,
  buildAtlasCrmBookingPayload,
  emitAtlasCrmBookingEvent,
  signAtlasCrmPayload,
} from '../packages/core/src/atlas-crm-webhook.ts';
import { createHmac } from 'node:crypto';

let failures = 0;
function check(name: string, ok: boolean) {
  if (ok) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${name}`);
  }
}

console.log('── portfolio webhook ──');
check('unset URL is a no-op', portfolioWebhookConfig({}).disabledReason !== null);

const payload = buildPortfolioWebhookPayload({
  event: 'lead.qualified',
  externalId: 'lead_1',
  businessName: 'Hill Country HVAC',
  websiteUrl: 'https://example.test',
  industry: 'HVAC',
  contactName: 'Pat',
  contactEmail: 'pat@example.test',
  contactPhone: '+15125550100',
});
check('payload carries shared ids', payload.idempotency_key === 'lead.qualified:lead_1' && payload.external_id === 'lead_1');
check('payload includes BuildMyBot optional fields', payload.source === 'apex' && payload.event_type === 'lead.qualified');
check('unset BuildMyBot env is a no-op', portfolioWebhookConfig({}).disabledReason !== null);
check('BuildMyBot origin resolves to /api/webhooks/apex', portfolioWebhookConfig({
  BUILDMYBOT_WEBHOOK_URL: 'https://www.buildmybot.app',
  BUILDMYBOT_WEBHOOK_SECRET: 'bmb-secret',
}).url === 'https://www.buildmybot.app/api/webhooks/apex');
check('legacy outbound pair still enables the hook', portfolioWebhookConfig({
  APEX_OUTBOUND_WEBHOOK_URL: 'https://hooks.example.test/tenant/apex?route=test',
  APEX_OUTBOUND_WEBHOOK_SECRET: 'legacy-secret',
}).url === 'https://hooks.example.test/tenant/apex?route=test');
check('explicit legacy path and query are preserved', portfolioWebhookConfig({
  APEX_PORTFOLIO_WEBHOOK_URL: 'https://hooks.example.test/tenant/apex?route=test',
  APEX_PORTFOLIO_WEBHOOK_SECRET: 'legacy-secret',
}).url === 'https://hooks.example.test/tenant/apex?route=test');
check('mixed URL and secret families stay disabled', portfolioWebhookConfig({
  BUILDMYBOT_WEBHOOK_URL: 'https://www.buildmybot.app',
  APEX_PORTFOLIO_WEBHOOK_SECRET: 'legacy-secret',
}).disabledReason !== null);
check('ICP vertical is flagged', payload.icp === true);
check('off-ICP is not flagged as ICP', buildPortfolioWebhookPayload({
  event: 'lead.qualified', externalId: 'x', businessName: 'Cafe', industry: 'Restaurant',
}).icp === false);

async function main() {
  const skipped = await emitPortfolioWebhook(payload, { config: portfolioWebhookConfig({}) });
  check('emit is a no-op when unset', skipped.skipped === true && skipped.sent === false);

  let posted: { url: string; headers: Record<string, string>; body: string } | null = null;
  const sent = await emitPortfolioWebhook(payload, {
    config: { url: 'https://www.buildmybot.app/api/webhooks/apex', secret: 'portfolio-secret', disabledReason: null },
    now: new Date('2026-12-28T15:00:00.000Z'),
    fetchFn: async (url, init) => {
      posted = { url, headers: init.headers, body: init.body };
      return { status: 202 };
    },
  });
  const bmbExpectedTs = String(Math.floor(Date.parse('2026-12-28T15:00:00.000Z') / 1000));
  const bmbExpectedSig = `sha256=${createHmac('sha256', 'portfolio-secret').update(`${bmbExpectedTs}.${posted?.body ?? ''}`).digest('hex')}`;
  check('signed POST is sent when configured', sent.sent === true && posted !== null);
  check('BuildMyBot timestamp header is unix seconds', posted?.headers['X-Apex-Timestamp'] === bmbExpectedTs);
  check('BuildMyBot signature matches timestamp.rawBody', posted?.headers['X-Apex-Signature'] === bmbExpectedSig);
  check('body includes contact block', Boolean(posted?.body.includes('"business_name":"Hill Country HVAC"')));
  check('booked payload includes booked_at', Boolean(buildPortfolioWebhookPayload({
    event: 'lead.booked', externalId: 'meet_1', businessName: 'Hill Country HVAC', bookedAt: '2026-12-28T15:00:00.000Z',
  }).booked_at === '2026-12-28T15:00:00.000Z'));

  console.log('── atlas crm webhook ──');
  check('atlas unset is a no-op', atlasCrmWebhookConfig({}).disabledReason !== null);
  check('atlas origin resolves to /api/integrations/apex', atlasCrmWebhookConfig({
    ATLAS_CRM_WEBHOOK_URL: 'https://crm.example.test',
    ATLAS_CRM_WEBHOOK_SECRET: 'atlas-secret',
  }).url === 'https://crm.example.test/api/integrations/apex');

  const atlasPayload = buildAtlasCrmBookingPayload({
    kind: 'booking',
    meetingId: 'meet_1',
    idempotencyKey: 'calendar:booking:meet_1:2026-12-28T15:00:00.000Z',
    occurredAt: new Date('2026-12-28T15:00:00.000Z'),
    summary: 'Booked Discovery call',
    contactId: 'contact_1',
    contactName: 'Jordan Hale',
    contactEmail: 'jordan@example.test',
    title: 'Discovery call',
    start: new Date('2026-12-29T16:00:00.000Z'),
    end: new Date('2026-12-29T16:30:00.000Z'),
    status: 'scheduled',
    timezone: 'America/Chicago',
  });
  check('atlas event maps booking to booking.created', atlasPayload.event === 'booking.created');
  check('atlas timeline kind stays booking', atlasPayload.timeline.event_kind === 'booking');
  check('atlas payload carries shared ids', atlasPayload.external_id === 'meet_1' && atlasPayload.idempotency_key.startsWith('calendar:booking:meet_1:'));
  check('reschedule maps to booking.rescheduled', buildAtlasCrmBookingPayload({
    kind: 'reschedule', meetingId: 'meet_1', idempotencyKey: 'k', occurredAt: new Date(), summary: 'Rescheduled',
  }).event === 'booking.rescheduled');
  check('cancellation maps to booking.cancelled', buildAtlasCrmBookingPayload({
    kind: 'cancellation', meetingId: 'meet_1', idempotencyKey: 'k', occurredAt: new Date(), summary: 'Cancelled',
  }).timeline.event_kind === 'cancellation');
  check('no_show maps to booking.no_show', buildAtlasCrmBookingPayload({
    kind: 'no_show', meetingId: 'meet_1', idempotencyKey: 'k', occurredAt: new Date(), summary: 'No-show',
  }).event === 'booking.no_show');

  const atlasSkipped = await emitAtlasCrmBookingEvent(atlasPayload, { config: atlasCrmWebhookConfig({}) });
  check('atlas emit is a no-op when unset', atlasSkipped.skipped === true && atlasSkipped.sent === false);

  let atlasPosted: { url: string; headers: Record<string, string>; body: string } | null = null;
  const atlasSent = await emitAtlasCrmBookingEvent(atlasPayload, {
    config: { url: 'https://crm.example.test/api/integrations/apex', secret: 'atlas-secret', disabledReason: null },
    now: new Date('2026-12-28T15:00:00.000Z'),
    fetchFn: async (url, init) => {
      atlasPosted = { url, headers: init.headers, body: init.body };
      return { status: 200 };
    },
  });
  const expectedTs = String(Math.floor(Date.parse('2026-12-28T15:00:00.000Z') / 1000));
  const expectedSig = `sha256=${createHmac('sha256', 'atlas-secret').update(`${expectedTs}.${atlasPosted?.body ?? ''}`).digest('hex')}`;
  check('atlas signed POST is sent when configured', atlasSent.sent === true && atlasPosted !== null);
  check('atlas timestamp header is unix seconds', atlasPosted?.headers['X-Atlas-Timestamp'] === expectedTs);
  check('atlas signature matches timestamp.rawBody', atlasPosted?.headers['X-Atlas-Signature'] === expectedSig);
  check('atlas idempotency header matches payload', atlasPosted?.headers['X-Atlas-Idempotency-Key'] === atlasPayload.idempotency_key);
  check('sign helper matches header', signAtlasCrmPayload('atlas-secret', expectedTs, atlasPosted?.body ?? '') === expectedSig);

  console.log('── voice router language ──');
  check('empty provider lists stay compatible', providerSupportsLanguage({}, { language: 'en', dialect: 'en-US' }) === true);
  check('matching dialect is accepted', providerSupportsLanguage({ supportedDialects: ['en-US'] }, { dialect: 'en-US' }) === true);
  check('missing dialect is rejected', providerSupportsLanguage({ supportedDialects: ['es-MX'] }, { dialect: 'en-US' }) === false);
  check('missing language is rejected', providerSupportsLanguage({ supportedLanguages: ['es'] }, { language: 'en' }) === false);

  console.log('── call_transfer gating ──');
  check('transfer hidden without Telnyx', listRevenueCallTools({}).every((tool) => tool.name !== 'call_transfer'));
  check('transfer listed when Telnyx is configured', listRevenueCallTools({ TELNYX_API_KEY: 'key' }).some((tool) => tool.name === 'call_transfer'));
  check('configured helper reads TELNYX_API_KEY', callTransferConfigured({ TELNYX_API_KEY: 'k' }) === true);

  const booking = readFileSync(new URL('../packages/core/src/calendar/booking-service.ts', import.meta.url), 'utf8');
  check('booking service emits Atlas timeline kinds', booking.includes('notifyAtlasCrmTimeline') && booking.includes('isAtlasTimelineKind'));
  const production = readFileSync(new URL('../packages/core/src/calendar/production.ts', import.meta.url), 'utf8');
  check('booking TODO(crm) is resolved', !booking.includes('TODO(crm)'));
  check('production writes contact_timeline', production.includes('insertTimelineEvent') && production.includes('idempotency_key'));

  const privacy = readFileSync(new URL('../packages/dashboard/public/privacy.html', import.meta.url), 'utf8');
  const terms = readFileSync(new URL('../packages/dashboard/public/terms.html', import.meta.url), 'utf8');
  check('privacy back link is Apex home', privacy.includes('href="/"') && privacy.includes('Apex home') && !privacy.includes('&larr; apexwork.org'));
  check('terms back link is Apex home', terms.includes('href="/"') && terms.includes('Apex home') && !terms.includes('&larr; apexwork.org'));

  const consentRoutes = readFileSync(new URL('../packages/api-server/src/routes/ai-call-consent.ts', import.meta.url), 'utf8');
  check('public form stays closed until legal name is set', (consentRoutes.match(/if \(!sellerLegalName\(\)\) return closed\(res\);/g) ?? []).length === 2);

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall portfolio integration checks passed');
}

void main();
