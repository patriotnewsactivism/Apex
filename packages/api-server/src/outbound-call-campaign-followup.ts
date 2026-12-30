// Sends one plain-text follow-up when a campaign call ends and an email was
// captured on that call. The unique lead row makes a second hangup a no-op.

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db, outboundCallFollowupEmails } from '@workspace/db';
import {
  EMAIL_DECLINED_NOTE,
  extractSpokenEmail,
  followUpSettings,
  insertTimelineEvent,
  postResendEmail,
  renderFollowUpEmail,
  renderIntroEmail,
  scheduleCallAfterIntro,
  timezoneForLead,
} from '@workspace/core';
import { campaignConfig, getCampaign, getLead, getSession, patchLead, updateSession, type LeadRow, type SessionRow } from './outbound-call-campaign-store.js';

export async function saveCapturedEmail(lead: LeadRow, session: SessionRow, email: string): Promise<void> {
  const normalized = email.trim().toLowerCase();
  await patchLead(lead.id, { capturedEmail: normalized, emailDeclined: false });
  await updateSession(session.id, { capturedEmail: normalized });
  const contactId = session.crmContactId || lead.contactId;
  if (!contactId) return;
  try {
    await insertTimelineEvent(db, {
      contactId,
      channel: 'email',
      direction: 'inbound',
      actorType: 'agent',
      actorName: session.agentId || 'RT01',
      eventKind: 'note',
      subject: 'Email captured on call',
      bodyText: `Captured email: ${normalized}`,
      provider: 'telnyx',
      providerMessageId: `campaign-call:${session.id}:email`,
      sendRecordTable: 'outbound_call_sessions',
      sendRecordId: session.id,
    });
  } catch {
    // Lead and call rows still hold the address.
  }
}

export async function saveEmailDeclined(lead: LeadRow, session: SessionRow): Promise<void> {
  await patchLead(lead.id, {
    emailDeclined: true,
    notes: [lead.notes, EMAIL_DECLINED_NOTE].filter(Boolean).join('\n'),
  });
  const contactId = session.crmContactId || lead.contactId;
  if (!contactId) return;
  try {
    await insertTimelineEvent(db, {
      contactId,
      channel: 'email',
      direction: 'internal',
      actorType: 'agent',
      actorName: session.agentId || 'RT01',
      eventKind: 'note',
      subject: EMAIL_DECLINED_NOTE,
      bodyText: EMAIL_DECLINED_NOTE,
      provider: 'telnyx',
      providerMessageId: `campaign-call:${session.id}:email-declined`,
    });
  } catch {
    // The lead note is the durable flag.
  }
}

async function claimFollowUp(campaignId: string, leadId: string, sessionId: string, toEmail: string): Promise<boolean> {
  try {
    await db.insert(outboundCallFollowupEmails).values({
      id: randomUUID(),
      campaignId,
      leadId,
      sessionId,
      toEmail,
      status: 'sending',
    });
    return true;
  } catch {
    return false;
  }
}

async function finishFollowUp(campaignId: string, leadId: string, patch: { status: string; resendId?: string | null; error?: string | null }): Promise<void> {
  await db.update(outboundCallFollowupEmails).set({
    status: patch.status,
    resendId: patch.resendId ?? null,
    error: patch.error ?? null,
    updatedAt: new Date(),
  }).where(and(
    eq(outboundCallFollowupEmails.campaignId, campaignId),
    eq(outboundCallFollowupEmails.leadId, leadId),
  ));
}

export async function sendIntroEmail(lead: LeadRow, campaignId: string): Promise<boolean> {
  const campaign = await getCampaign(campaignId);
  if (!campaign || campaign.status !== 'running' || campaign.killSwitch) return false;
  if (lead.introEmailSentAt || lead.emailUnsubscribed) return false;
  const to = (lead.businessEmail || '').trim().toLowerCase();
  if (!to || !to.includes('@')) return false;
  const config = campaignConfig(campaign);
  if (config.followUp?.enabled === false) return false;
  const apiKey = process.env.RESEND_DONMATTHEWS_API_KEY?.trim();
  if (!apiKey) {
    await patchLead(lead.id, { introEmailStatus: 'skipped', skipReason: 'email sender not configured' });
    return false;
  }
  const rendered = renderIntroEmail({
    firstName: lead.decisionMakerName,
    businessName: lead.businessName,
    websiteUrl: lead.websiteUrl,
    websiteProblem: lead.websiteProblem,
    settings: followUpSettings(process.env, config.followUp),
  });
  const sent = await postResendEmail({
    apiKey,
    from: rendered.from,
    to: [to],
    replyTo: rendered.replyTo,
    subject: rendered.subject,
    text: rendered.text,
  });
  if (!sent.ok || !sent.id) {
    await patchLead(lead.id, { introEmailStatus: 'failed' });
    return false;
  }
  const tz = timezoneForLead(lead.state, lead.phoneE164) || 'America/Chicago';
  const callAfter = scheduleCallAfterIntro(new Date(), config.followUp?.emailToCallDelayHours ?? 3, tz);
  await patchLead(lead.id, {
    introEmailSentAt: new Date(),
    introEmailStatus: 'sent',
    introResendId: sent.id,
    callAfter,
  });
  const contactId = lead.contactId;
  if (contactId) {
    await insertTimelineEvent(db, {
      contactId,
      channel: 'email',
      direction: 'outbound',
      actorType: 'agent',
      actorName: config.agent.agentId || 'RT01',
      eventKind: 'email',
      subject: rendered.subject,
      bodyText: `${rendered.text}\n\nResend id: ${sent.id}\nSent at: ${new Date().toISOString()}`,
      provider: 'resend',
      providerMessageId: sent.id,
      sendRecordTable: 'outbound_call_leads',
      sendRecordId: lead.id,
    }).catch(() => undefined);
  }
  return true;
}

export async function sendCampaignFollowUp(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session?.leadId) return;
  const lead = await getLead(session.leadId);
  const campaign = await getCampaign(session.campaignId);
  if (!lead || !campaign) return;
  const config = campaignConfig(campaign);
  const isVm = Boolean(session.voicemailLeft)
    || session.status === 'voicemail'
    || session.outcome === 'voicemail'
    || session.outcome === 'voicemail_no_message';
  const rawEmail = isVm
    ? ''
    : (session.capturedEmail || lead.capturedEmail || extractSpokenEmail(session.transcript) || '').trim().toLowerCase();
  const email = /@donmatthews\.live$/i.test(rawEmail) ? '' : rawEmail;


  const skip = async (status: string, reason: string) => {
    await updateSession(session.id, { followUpEmailStatus: status });
    const contactId = session.crmContactId || lead.contactId;
    if (!contactId) return;
    try {
      await insertTimelineEvent(db, {
        contactId,
        channel: 'email',
        direction: 'outbound',
        actorType: 'agent',
        actorName: session.agentId || 'RT01',
        eventKind: 'email',
        subject: 'Follow-up email not sent',
        bodyText: reason,
        provider: 'resend',
        providerMessageId: `campaign-followup:${session.campaignId}:${lead.id}:${status}`,
        sendRecordTable: 'outbound_call_sessions',
        sendRecordId: session.id,
      });
    } catch {
      // Status is stored on the call row.
    }
  };

  if (config.followUp?.enabled === false) return skip('skipped', 'Follow-up email is turned off.');
  if (lead.emailUnsubscribed) return skip('skipped', 'Lead unsubscribed from follow-up email.');
  if (lead.emailDeclined || session.outcome === 'dnc' || session.outcome === 'not_interested') {
    return skip('skipped', lead.emailDeclined ? EMAIL_DECLINED_NOTE : 'No follow-up after this call outcome.');
  }
  if (!email) return skip('skipped', 'No email captured on the call.');
  if (lead.followUpEmailSentAt) return;

  const claimed = await claimFollowUp(session.campaignId, lead.id, session.id, email);
  if (!claimed) return;

  const apiKey = process.env.RESEND_DONMATTHEWS_API_KEY?.trim();
  if (!apiKey) {
    await finishFollowUp(session.campaignId, lead.id, { status: 'skipped', error: 'email sender not configured' });
    await skip('skipped', 'email sender not configured');
    return;
  }

  const rendered = renderFollowUpEmail({
    firstName: lead.websiteContactName || lead.decisionMakerName,
    websiteUrl: lead.websiteUrl,
    businessName: lead.businessName,
    websiteProblem: lead.websiteProblem,
    settings: followUpSettings(process.env, config.followUp),
  });

  let lastError = 'send failed';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const sent = await postResendEmail({
        apiKey,
        from: rendered.from,
        to: [email],
        replyTo: rendered.replyTo,
        subject: rendered.subject,
        text: rendered.text,
      });
      if (sent.ok && sent.id) {
        await finishFollowUp(session.campaignId, lead.id, { status: 'sent', resendId: sent.id });
        await updateSession(session.id, { followUpEmailStatus: 'sent', followUpResendId: sent.id, capturedEmail: email });
        await patchLead(lead.id, { followUpEmailSentAt: new Date(), capturedEmail: email });
        const contactId = session.crmContactId || lead.contactId;
        if (contactId) {
          await insertTimelineEvent(db, {
            contactId,
            channel: 'email',
            direction: 'outbound',
            actorType: 'agent',
            actorName: session.agentId || 'RT01',
            eventKind: 'email',
            subject: rendered.subject,
            bodyText: `${rendered.text}\n\nResend id: ${sent.id}\nSent at: ${new Date().toISOString()}`,
            provider: 'resend',
            providerMessageId: sent.id,
            sendRecordTable: 'outbound_call_followup_emails',
            sendRecordId: session.id,
          }).catch(() => undefined);
        }
        return;
      }
      lastError = sent.error || 'send failed';
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'send failed';
    }
  }
  await finishFollowUp(session.campaignId, lead.id, { status: 'failed', error: lastError.slice(0, 300) });
  await updateSession(session.id, { followUpEmailStatus: 'failed' });
}
