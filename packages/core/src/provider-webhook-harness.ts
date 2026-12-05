// Provider webhook test harness (overhaul Phase 6 gap closure).
//
// Phase 6 normalized provider engagement events and applied them
// idempotently against the DB, but nothing proved the write-back shape
// without a real provider. This harness builds synthetic, HMAC-signed
// events for email / SMS / call engagement, verifies them through the
// same signature check the generic webhook route uses, normalizes them
// through the production normalizer, and applies them to an in-memory
// write-back store that mirrors applyEngagementEvent's contract:
// provider_events unique (provider, external_event_id) is the dedupe
// gate, so replaying the identical signed event writes nothing twice.
//
// No real provider, no network, no sends. The live proof still owed is
// a real Resend/Telnyx/Cartesia webhook hitting the deployed route;
// this harness proves everything up to that boundary.

import {
  normalizeEngagementEvent,
  signWebhookPayload,
  verifyWebhookSignature,
  type NormalizedEngagement,
} from './reporting-integrations.js';

export interface SyntheticProviderEvent {
  provider: string;
  /** Exact JSON body a provider would POST. */
  rawBody: string;
  /** x-apex-signature header value for rawBody. */
  signature: string;
  body: Record<string, unknown>;
}

function synthetic(
  provider: string,
  secret: string,
  body: Record<string, unknown>,
): SyntheticProviderEvent {
  const rawBody = JSON.stringify(body);
  return { provider, rawBody, signature: signWebhookPayload(secret, rawBody), body };
}

/** Synthetic signed engagement events, one per write-back shape. */
export function syntheticEngagementEvents(
  secret: string,
  opts: { contactId?: string; email?: string; phone?: string; idPrefix?: string } = {},
): SyntheticProviderEvent[] {
  const contactId = opts.contactId ?? 'contact-harness-1';
  const email = opts.email ?? 'harness@example.invalid';
  const phone = opts.phone ?? '+15555550100';
  const p = opts.idPrefix ?? 'harness';
  const at = '2026-12-05T12:00:00.000Z';
  return [
    synthetic('resend', secret, {
      id: `${p}-email-open-1`, type: 'email.opened', created_at: at,
      data: { contact_id: contactId, email },
    }),
    synthetic('resend', secret, {
      id: `${p}-email-click-1`, type: 'email.clicked', created_at: at,
      data: { contact_id: contactId, email },
    }),
    synthetic('resend', secret, {
      id: `${p}-email-bounce-1`, type: 'email.bounced', created_at: at,
      data: { contact_id: contactId, email },
    }),
    synthetic('telnyx', secret, {
      id: `${p}-sms-reply-1`, type: 'message.received', created_at: at,
      data: { contact_id: contactId, phone },
    }),
    synthetic('telnyx', secret, {
      id: `${p}-sms-optout-1`, type: 'sms.opt_out', created_at: at,
      data: { contact_id: contactId, phone },
    }),
    synthetic('cartesia', secret, {
      id: `${p}-call-1`, type: 'call.completed', created_at: at,
      data: { contact_id: contactId, phone, disposition: 'booked' },
    }),
  ];
}

export interface HarnessWriteBack {
  timeline: Array<{ contactId: string | null; kind: string; channel: string; direction: string }>;
  dripStops: Array<{ contactId: string; status: string; kind: string }>;
  suppressions: Array<{ destination: string; channel: string; reason: string }>;
  attributions: Array<{ contactId: string; kind: string }>;
  /** (provider, externalEventId) pairs already applied — the dedupe gate. */
  appliedEventKeys: Set<string>;
}

export function createHarnessWriteBack(): HarnessWriteBack {
  return {
    timeline: [],
    dripStops: [],
    suppressions: [],
    attributions: [],
    appliedEventKeys: new Set(),
  };
}

export interface HarnessApplyResult {
  accepted: boolean;
  reason: string;
  deduped: boolean;
  event: NormalizedEngagement | null;
}

/**
 * Verify + normalize + apply one synthetic event to the in-memory
 * write-back store, mirroring applyEngagementEvent's action contract.
 * Bad signature or unknown shape: rejected, nothing written. Replay of
 * an applied (provider, external_event_id): deduped, nothing written.
 */
export function applySyntheticProviderEvent(
  store: HarnessWriteBack,
  secret: string,
  input: { provider: string; rawBody: string; signature?: string },
): HarnessApplyResult {
  if (!secret) {
    return { accepted: false, reason: 'no secret configured (fail closed)', deduped: false, event: null };
  }
  if (!verifyWebhookSignature(secret, input.rawBody, input.signature)) {
    return { accepted: false, reason: 'invalid signature', deduped: false, event: null };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(input.rawBody) as Record<string, unknown>;
  } catch {
    return { accepted: false, reason: 'invalid JSON', deduped: false, event: null };
  }
  const event = normalizeEngagementEvent(input.provider, body);
  if (!event) {
    return { accepted: false, reason: 'unrecognized event shape', deduped: false, event: null };
  }
  const key = `${event.provider}:${event.externalEventId}`;
  if (store.appliedEventKeys.has(key)) {
    return { accepted: true, reason: 'replay deduped; nothing written twice', deduped: true, event };
  }
  store.appliedEventKeys.add(key);

  if (event.actions.includes('timeline')) {
    store.timeline.push({
      contactId: event.contactId,
      kind: event.kind === 'call_outcome' && event.disposition
        ? `call_${event.disposition}` : event.kind,
      channel: event.channel,
      direction: event.direction,
    });
  }
  const stopStatus = event.actions.includes('stop_drip_reply')
    ? 'stopped_reply'
    : event.actions.includes('stop_drip_opt_out') ? 'stopped_opt_out' : null;
  if (stopStatus && event.contactId) {
    store.dripStops.push({ contactId: event.contactId, status: stopStatus, kind: event.kind });
  }
  if (event.actions.includes('suppress') && event.destination) {
    store.suppressions.push({
      destination: event.destination,
      channel: event.channel === 'sms' ? 'sms' : 'email',
      reason: event.kind,
    });
  }
  if (event.actions.includes('attribute_pipeline') && event.contactId) {
    store.attributions.push({ contactId: event.contactId, kind: event.kind });
  }
  return { accepted: true, reason: 'applied', deduped: false, event };
}

/**
 * Full harness run: apply every synthetic event, then replay every one
 * verbatim. Returns counts proving first pass writes and replay does not.
 */
export function runProviderWebhookHarness(secret: string): {
  store: HarnessWriteBack;
  firstPass: HarnessApplyResult[];
  replayPass: HarnessApplyResult[];
  countsAfterFirst: Record<string, number>;
  countsAfterReplay: Record<string, number>;
} {
  const store = createHarnessWriteBack();
  const events = syntheticEngagementEvents(secret);
  const counts = () => ({
    timeline: store.timeline.length,
    dripStops: store.dripStops.length,
    suppressions: store.suppressions.length,
    attributions: store.attributions.length,
  });
  const firstPass = events.map((e) =>
    applySyntheticProviderEvent(store, secret, {
      provider: e.provider, rawBody: e.rawBody, signature: e.signature,
    }),
  );
  const countsAfterFirst = counts();
  const replayPass = events.map((e) =>
    applySyntheticProviderEvent(store, secret, {
      provider: e.provider, rawBody: e.rawBody, signature: e.signature,
    }),
  );
  return { store, firstPass, replayPass, countsAfterFirst, countsAfterReplay: counts() };
}
