import { describe, expect, it } from 'vitest';
import {
  buildAgentEconomics,
  buildCampaignPerformance,
  buildCrossModuleFunnel,
  buildIntegrationRegistry,
  buildNewsroomEngagement,
  buildPipelineVelocity,
  buildWebinarReport,
  dryRunAutomation,
  explainAutomation,
  nextWebhookAttempt,
  normalizeEngagementEvent,
  signWebhookPayload,
  reportRowsToCsv,
  verifyWebhookSignature,
  webhookRetryDelaySeconds,
  type AutomationDefinition,
} from '@workspace/core';

const d = (iso: string) => new Date(iso);

describe('cross-module funnel math', () => {
  it('lead → qualified → deal → won with null-safe rates', () => {
    const leads = [
      { pipelineState: 'DISCOVERED', status: 'new', outreachAngle: null, campaignSegmentId: null, createdAt: d('2026-12-01'), qualifiedAt: null },
      { pipelineState: 'QUALIFIED', status: 'qualified', outreachAngle: 'x', campaignSegmentId: 's1', createdAt: d('2026-12-01'), qualifiedAt: d('2026-12-02') },
      { pipelineState: 'CAMPAIGN_READY', status: 'qualified', outreachAngle: 'y', campaignSegmentId: 's1', createdAt: d('2026-12-01'), qualifiedAt: d('2026-12-02') },
      { pipelineState: 'CONTACT_FOUND', status: 'new', outreachAngle: null, campaignSegmentId: null, createdAt: d('2026-12-01'), qualifiedAt: null },
    ];
    const deals = [
      { id: '1', status: 'won', amountUsd: 1000, source: 'newsroom', contactId: 'c1', createdAt: d('2026-12-02'), closedAt: d('2026-12-04'), updatedAt: d('2026-12-04') },
      { id: '2', status: 'lost', amountUsd: 500, source: null, contactId: null, createdAt: d('2026-12-02'), closedAt: d('2026-12-03'), updatedAt: d('2026-12-03') },
    ];
    const f = buildCrossModuleFunnel(leads, deals);
    expect(f).toMatchObject({ leads: 4, qualified: 2, deals: 2, won: 1, wonUsd: 1000 });
    expect(f.leadToQualified).toBe(0.5);
    expect(f.dealToWon).toBe(0.5);
    expect(buildCrossModuleFunnel([], []).leadToWon).toBeNull();
  });
});

describe('campaign performance keeps sent and received separate', () => {
  it('counts directions apart and replies per contact', () => {
    const messages = [
      { channel: 'sms', status: 'awaiting_clearance', storyId: 'st1', contactId: 'c1', createdAt: d('2026-12-01') },
      { channel: 'email', status: 'blocked', storyId: 'st1', contactId: 'c2', createdAt: d('2026-12-01') },
    ];
    const engagement = [
      { contactId: 'c1', direction: 'inbound', eventKind: 'sms_reply', channel: 'sms', occurredAt: d('2026-12-02') },
      { contactId: 'c1', direction: 'outbound', eventKind: 'sms', channel: 'sms', occurredAt: d('2026-12-01') },
      { contactId: 'c2', direction: 'inbound', eventKind: 'email_opened', channel: 'email', occurredAt: d('2026-12-02') },
      { contactId: 'c2', direction: 'internal', eventKind: 'call_booked', channel: 'phone', occurredAt: d('2026-12-02') },
    ];
    const p = buildCampaignPerformance(messages, engagement);
    expect(p.sent).toBe(1);
    expect(p.received).toBe(2);
    expect(p.opens).toBe(1);
    expect(p.callOutcomes).toEqual([{ disposition: 'booked', count: 1 }]);
    expect(p.byChannel.find((r) => r.key === 'sms')?.replyRate).toBe(1);
  });

  it('newsroom engagement reply rate over enrolled contacts', () => {
    const n = buildNewsroomEngagement(
      [
        { storyId: 's', status: 'stopped_reply', contactId: 'c1' },
        { storyId: 's', status: 'active', contactId: 'c2' },
      ],
      [],
      [{ contactId: 'c1', direction: 'inbound', eventKind: 'sms_reply', channel: 'sms', occurredAt: d('2026-12-02') }],
    );
    expect(n.replyRate).toBe(0.5);
    expect(n.stoppedReply).toBe(1);
  });
});

describe('webinar + agent economics + velocity', () => {
  it('attendee → answer → deal conversion', () => {
    const w = buildWebinarReport({
      catalogEntries: 1, sessions: 2,
      attendees: [{ id: 'a1', contactId: 'c1' }, { id: 'a2', contactId: null }],
      qualifyingAnswers: [{ attendeeId: 'a1' }, { attendeeId: 'a1' }],
      deals: [{ id: 'd1', status: 'open', amountUsd: 100, source: 'webinar', contactId: 'c1', createdAt: d('2026-12-01'), closedAt: null, updatedAt: d('2026-12-01') }],
    });
    expect(w.answerRate).toBe(0.5);
    expect(w.dealsFromAttendees).toBe(1);
    expect(w.conversionRate).toBe(0.5);
  });

  it('cost per outcome is null on free burn, real on paid', () => {
    const free = buildAgentEconomics([
      { agentId: 'a', module: null, artifactType: 'pr', artifactRef: 'PR1', costRoute: 'free', costMicros: 0, createdAt: d('2026-12-01') },
    ]);
    expect(free.costPerOutcomeUsd).toBeNull();
    const paid = buildAgentEconomics([
      { agentId: 'a', module: null, artifactType: 'pr', artifactRef: 'PR1', costRoute: 'paid', costMicros: 2_000_000, createdAt: d('2026-12-01') },
      { agentId: 'a', module: null, artifactType: 'pr', artifactRef: 'PR2', costRoute: 'paid', costMicros: 2_000_000, createdAt: d('2026-12-01') },
    ]);
    expect(paid.costPerOutcomeUsd).toBe(2);
  });

  it('aging buckets and stale deals', () => {
    const v = buildPipelineVelocity([
      { id: '1', status: 'open', amountUsd: 1, source: null, contactId: null, createdAt: d('2026-09-01'), closedAt: null, updatedAt: d('2026-09-02') },
      { id: '2', status: 'won', amountUsd: 1, source: null, contactId: null, createdAt: d('2026-12-01'), closedAt: d('2026-12-11'), updatedAt: d('2026-12-11') },
    ], d('2026-12-05'));
    expect(v.aging.find((b) => b.bucket === '90d+')?.count).toBe(1);
    expect(v.staleDeals).toBe(1);
    expect(v.avgWonCycleDays).toBe(10);
  });
});

describe('engagement normalization + attribution actions', () => {
  it('opens attribute, replies stop drip, bounces suppress', () => {
    const open = normalizeEngagementEvent('resend', { id: 'e1', type: 'email.opened', data: { contact_id: 'c1' } });
    expect(open?.kind).toBe('email_opened');
    expect(open?.actions).toContain('attribute_pipeline');
    const reply = normalizeEngagementEvent('telnyx', { id: 'e2', type: 'message.received', data: { contact_id: 'c1' } });
    expect(reply?.actions).toContain('stop_drip_reply');
    const bounce = normalizeEngagementEvent('resend', { id: 'e3', type: 'email.bounced', data: { email: 'a@b.c' } });
    expect(bounce?.actions).toContain('suppress');
    expect(normalizeEngagementEvent('x', { type: 'email.opened' })).toBeNull();
  });
});

describe('webhook signing + retry', () => {
  it('HMAC verifies, tampering fails, backoff caps', () => {
    const sig = signWebhookPayload('secret', '{"a":1}');
    expect(verifyWebhookSignature('secret', '{"a":1}', sig)).toBe(true);
    expect(verifyWebhookSignature('secret', '{"a":2}', sig)).toBe(false);
    expect(verifyWebhookSignature('', '{"a":1}', sig)).toBe(false);
    expect(webhookRetryDelaySeconds(1)).toBe(30);
    expect(webhookRetryDelaySeconds(20)).toBe(3600);
    expect(nextWebhookAttempt(5).status).toBe('failed');
    expect(nextWebhookAttempt(1, d('2026-12-05T00:00:00Z')).nextAttemptAt).toBe('2026-12-05T00:00:30.000Z');
  });
});

describe('integration registry honesty', () => {
  it('social is stub, env-only is configured, connection wins', () => {
    const reg = buildIntegrationRegistry({
      envConfigured: { telnyx: true },
      connections: [{ provider: 'resend', status: 'connected', updatedAt: d('2026-12-01'), lastError: null }],
      marketingProviders: ['mailchimp'],
    });
    expect(reg.find((r) => r.id === 'social')?.state).toBe('stub');
    expect(reg.find((r) => r.id === 'telnyx')?.state).toBe('configured');
    expect(reg.find((r) => r.id === 'resend')?.state).toBe('connected');
    expect(reg.find((r) => r.id === 'stripe')?.state).toBe('not_connected');
  });
});

describe('explainable automations', () => {
  const automation: AutomationDefinition = {
    id: 'newsroom:1', name: 'Drip', trigger: 'story published',
    conditions: [
      { field: 'consent', op: 'eq', value: 'granted' },
      { field: 'suppressed', op: 'eq', value: false },
      { field: 'tags', op: 'contains', value: 'vip' },
    ],
    actions: ['stage sms day 0'], status: 'active', lastRunAt: null, lastRunOutcome: null,
  };
  it('explains match and non-match per condition', () => {
    const yes = explainAutomation(automation, { consent: 'granted', suppressed: false, tags: ['vip'] });
    expect(yes.matched).toBe(true);
    expect(yes.wouldRun).toEqual(['stage sms day 0']);
    const no = explainAutomation(automation, { consent: 'granted', suppressed: true, tags: [] });
    expect(no.matched).toBe(false);
    expect(no.reasons.filter((r) => !r.passed)).toHaveLength(2);
    expect(no.wouldRun).toEqual([]);
  });
  it('dry-run counts without side effects; paused never matches', () => {
    const result = dryRunAutomation(automation, [
      { consent: 'granted', suppressed: false, tags: ['vip'] },
      { consent: 'denied', suppressed: false, tags: ['vip'] },
    ]);
    expect(result).toMatchObject({ matched: 1, total: 2 });
    expect(explainAutomation({ ...automation, status: 'paused' },
      { consent: 'granted', suppressed: false, tags: ['vip'] }).matched).toBe(false);
  });
});

describe('csv export', () => {
  it('escapes commas and quotes', () => {
    expect(reportRowsToCsv([{ a: 'x,y', b: 1 }, { a: 'q"z', b: null }])).toBe('a,b\n"x,y",1\n"q""z",\n');
    expect(reportRowsToCsv([])).toBe('');
  });
});
