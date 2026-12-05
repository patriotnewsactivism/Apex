import { describe, expect, it } from 'vitest';
import {
  advanceDrip,
  channelExclusion,
  normalizeDripSteps,
  parseFeed,
  personalizeMessage,
  personalizeWithOptionalLlm,
  replyStopsDrip,
  scheduleEnrollment,
  selectSegment,
  type HubContact,
  type HubStory,
} from '../../../core/src/newsroom-hub.js';

const story: HubStory = {
  id: 'story-1',
  headline: 'Sheriff releases bodycam timeline',
  summary: 'The timeline covers the May incident.',
  body: 'Full body.',
  category: 'accountability',
  sourceUrl: 'https://wtpnews.org/story',
  topicTags: ['accountability'],
};

function contact(overrides: Partial<HubContact> = {}): HubContact {
  return {
    id: 'c1',
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: null,
    companyId: 'co1',
    companyName: 'Acme News',
    industry: 'media',
    title: 'Editor',
    email: 'jane@acme.example',
    phoneE164: '+15551234567',
    city: 'Houston',
    state: 'TX',
    tags: ['press', 'accountability'],
    lifecycleStage: 'lead',
    status: 'active',
    doNotContact: false,
    consent: {},
    suppressedChannels: [],
    pipelineStages: ['qualified_deal'],
    lastDiscussion: {
      summary: 'she asked for the records request status',
      topic: 'records request',
      occurredAt: '2026-12-01T00:00:00.000Z',
    },
    lastReplyAt: null,
    ...overrides,
  };
}

describe('segment selection with consent/suppression gates', () => {
  it('includes matching reachable contacts and reports exclusions', () => {
    const result = selectSegment(
      [
        contact(),
        contact({ id: 'c2', doNotContact: true }),
        contact({ id: 'c3', suppressedChannels: ['all'] }),
        contact({ id: 'c4', consent: { email: 'revoked', sms: 'denied', phone: 'denied' } }),
        contact({ id: 'c5', tags: ['other'], pipelineStages: [] }),
        contact({ id: 'c6', email: null, phoneE164: null }),
      ],
      { tags: ['press'] },
      ['email', 'sms', 'phone'],
    );
    expect(result.included.map((row) => row.id)).toEqual(['c1']);
    expect(result.excludedCounts.do_not_contact).toBe(1);
    expect(result.excludedCounts.suppressed).toBe(1);
    expect(result.excludedCounts.consent_denied).toBe(1);
    expect(result.excludedCounts.segment_mismatch).toBe(1);
    expect(result.excludedCounts.no_destination).toBe(1);
  });

  it('a channel suppression blocks only that channel', () => {
    const row = contact({ suppressedChannels: ['sms'] });
    expect(channelExclusion(row, 'sms')).toBe('suppressed');
    expect(channelExclusion(row, 'email')).toBeNull();
    const result = selectSegment([row], {}, ['email', 'sms']);
    expect(result.included).toHaveLength(1);
  });

  it('matches pipeline stage, territory, and prior-topic interest', () => {
    const result = selectSegment(
      [contact(), contact({ id: 'c2', state: 'OK', city: 'Tulsa' })],
      {
        pipelineStages: ['qualified_deal'],
        territories: ['TX'],
        topicInterests: ['accountability'],
        requirePriorDiscussion: true,
      },
      ['email'],
    );
    expect(result.included.map((row) => row.id)).toEqual(['c1']);
  });
});

describe('personalization', () => {
  it('references the prior discussion on every channel', () => {
    for (const channel of ['email', 'sms', 'phone'] as const) {
      const message = personalizeMessage(contact(), story, channel);
      expect(message).not.toBeNull();
      expect(message!.body).toContain('records request');
      expect(message!.priorDiscussionRef).toContain('records request');
      expect(message!.generator).toBe('deterministic');
    }
  });

  it('renders templates and leaves unknown tokens visible', () => {
    const message = personalizeMessage(contact(), story, 'sms', {
      smsText: 'Hi {firstName} at {company}: {headline} {mystery}',
    });
    expect(message!.body).toBe('Hi Jane at Acme News: Sheriff releases bodycam timeline {mystery}');
  });

  it('returns null for a suppressed channel instead of generating copy', () => {
    expect(personalizeMessage(contact({ suppressedChannels: ['email'] }), story, 'email')).toBeNull();
    expect(personalizeMessage(contact({ doNotContact: true }), story, 'sms')).toBeNull();
  });

  it('optional LLM rewrite falls back to deterministic on failure', async () => {
    const ok = await personalizeWithOptionalLlm(contact(), story, 'email', {}, async () => 'Rewritten body');
    expect(ok!.body).toBe('Rewritten body');
    expect(ok!.generator).toBe('llm');
    const failed = await personalizeWithOptionalLlm(contact(), story, 'email', {}, async () => {
      throw new Error('provider down');
    });
    expect(failed!.generator).toBe('deterministic');
    expect(failed!.body).toContain('Jane');
  });
});

describe('drip state machine', () => {
  const steps = normalizeDripSteps(undefined);
  const start = new Date('2026-12-05T12:00:00.000Z');

  it('defaults to text, then email, then call over days', () => {
    expect(steps).toEqual([
      { channel: 'sms', delayDays: 0 },
      { channel: 'email', delayDays: 2 },
      { channel: 'phone', delayDays: 5 },
    ]);
    const state = scheduleEnrollment(steps, start);
    expect(state.status).toBe('active');
    expect(state.nextAt).toBe(start.toISOString());
  });

  it('advances step by step and completes after the last', () => {
    let state = scheduleEnrollment(steps, start);
    state = advanceDrip(state, steps, start, { kind: 'step_staged', at: start });
    expect(state.stepIndex).toBe(1);
    expect(state.status).toBe('waiting');
    expect(state.nextAt).toBe('2026-12-07T12:00:00.000Z');
    state = advanceDrip(state, steps, start, {
      kind: 'step_staged',
      at: new Date('2026-12-07T12:00:00.000Z'),
    });
    expect(state.stepIndex).toBe(2);
    state = advanceDrip(state, steps, start, {
      kind: 'step_staged',
      at: new Date('2026-12-10T12:00:00.000Z'),
    });
    expect(state.status).toBe('completed');
    expect(state.nextAt).toBeNull();
  });

  it('reply, opt-out, and suppression stop from any non-terminal state', () => {
    const state = scheduleEnrollment(steps, start);
    expect(advanceDrip(state, steps, start, { kind: 'reply', at: start }).status).toBe('stopped_reply');
    expect(advanceDrip(state, steps, start, { kind: 'opt_out', at: start }).status).toBe('stopped_opt_out');
    expect(advanceDrip(state, steps, start, { kind: 'suppressed', at: start }).status).toBe('stopped_suppressed');
    const stopped = advanceDrip(state, steps, start, { kind: 'reply', at: start });
    expect(advanceDrip(stopped, steps, start, { kind: 'step_staged', at: start })).toEqual(stopped);
  });

  it('only a reply after enrollment stops the drip', () => {
    expect(replyStopsDrip(start, '2026-12-05T13:00:00.000Z')).toBe(true);
    expect(replyStopsDrip(start, '2026-12-01T00:00:00.000Z')).toBe(false);
    expect(replyStopsDrip(start, null)).toBe(false);
  });
});

describe('feed intake', () => {
  it('parses RSS with dedupe keys, categories, and stripped HTML', () => {
    const xml = `<?xml version="1.0"?><rss><channel>
      <item><title><![CDATA[First &amp; Foremost]]></title><link>https://wtpnews.org/a</link>
      <guid>guid-a</guid><description>&lt;p&gt;Summary &lt;b&gt;one&lt;/b&gt;&lt;/p&gt;</description>
      <category>accountability</category><pubDate>Fri, 05 Dec 2026 12:00:00 GMT</pubDate></item>
      <item><title>Duplicate</title><link>https://wtpnews.org/a2</link><guid>guid-a</guid></item>
      <item><title></title><link>https://wtpnews.org/skip</link></item>
    </channel></rss>`;
    const articles = parseFeed(xml);
    expect(articles).toHaveLength(1);
    expect(articles[0]!.externalId).toBe('guid-a');
    expect(articles[0]!.headline).toBe('First & Foremost');
    expect(articles[0]!.summary).toBe('Summary one');
    expect(articles[0]!.topicTags).toEqual(['accountability']);
    expect(articles[0]!.publishedAt).toBe('2026-12-05T12:00:00.000Z');
  });

  it('parses Atom entries with alternate links', () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title>Atom story</title><id>urn:1</id>
      <link rel="alternate" href="https://wtpnews.org/atom"/>
      <summary>Atom summary</summary><published>2026-12-04T00:00:00Z</published>
    </entry></feed>`;
    const articles = parseFeed(xml);
    expect(articles).toHaveLength(1);
    expect(articles[0]!.sourceUrl).toBe('https://wtpnews.org/atom');
    expect(articles[0]!.externalId).toBe('urn:1');
  });
});
