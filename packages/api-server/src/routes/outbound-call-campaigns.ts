import { Router, type Request, type Response } from 'express';
import {
  ALL_PARTY_CONSENT_STATES,
  DEFAULT_ALLOWED_STATES,
  LEAD_CSV_FIELDS,
  US_STATES,
  csvRowsToObjects,
  defaultAiDisclosureRequired,
  defaultCampaignConfig,
  mapLeadRow,
  mergeConfig,
  parseCampaignCsv,
  suggestColumnMapping,
  timezoneForLead,
} from '@workspace/core';
import { operatorDashboardSessionValid } from '../operator-session.js';
import { getCampaignQa } from '../outbound-call-campaign-qa.js';
import {
  campaignConfig,
  campaignFunnel,
  createCampaign,
  getCampaign,
  getLead,
  getSession,
  importLeads,
  listCampaigns,
  listDnc,
  listEvents,
  agentStats,
  listLeads,
  listSessions,
  patchLead,
  reflagLeadsForStates,
  updateCampaign,
  addDnc,
} from '../outbound-call-campaign-store.js';
import {
  handleCampaignWebhook,
  joinLiveCall,
  listCampaignVoices,
  previewCartesiaVoice,
  readAudio,
  startTestCall,
  takeoverCall,
  AgentMuteError,
  isCallAgentMuted,
  setCallAgentMuted,
} from '../outbound-call-campaign-dialer.js';

function webhookSecret(): string | null {
  return process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET
    || process.env.OUTBOUND_CAMPAIGN_WEBHOOK_SECRET
    || process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET
    || null;
}

function requireWebhookKey(req: Request, res: Response): boolean {
  const expected = webhookSecret();
  const got = typeof req.query.key === 'string' ? req.query.key : '';
  if (!expected || got !== expected) {
    res.status(401).json({ error: 'Invalid webhook key.' });
    return false;
  }
  return true;
}

async function requireOperator(req: Request, res: Response): Promise<boolean> {
  const token = req.header('X-Apex-Operator-Session');
  if (!(await operatorDashboardSessionValid(token))) {
    res.status(403).json({ error: 'Sign in on the dashboard to change or start a campaign.' });
    return false;
  }
  return true;
}

export function createOutboundCampaignPublicRouter(): Router {
  const router = Router();

  router.post('/webhook', async (req, res) => {
    if (!requireWebhookKey(req, res)) return;
    res.status(200).json({ ok: true });
    try {
      await handleCampaignWebhook((req.body ?? {}) as Record<string, unknown>);
    } catch (error) {
      console.error('[outbound-campaigns] webhook failed', error instanceof Error ? error.message : 'error');
    }
  });

  router.get('/audio/:id', (req, res) => {
    if (!requireWebhookKey(req, res)) return;
    const audio = readAudio(req.params.id);
    if (!audio) {
      res.status(404).json({ error: 'Audio expired.' });
      return;
    }
    res.setHeader('Content-Type', audio.contentType);
    res.send(Buffer.from(audio.bytes));
  });

  return router;
}

export function createOutboundCampaignRouter(): Router {
  const router = Router();

  router.get('/meta', (_req, res) => {
    const now = new Date();
    res.json({
      fields: LEAD_CSV_FIELDS,
      states: US_STATES,
      allPartyConsentStates: ALL_PARTY_CONSENT_STATES,
      defaultAllowedStates: DEFAULT_ALLOWED_STATES,
      aiDisclosureDefaults: Object.fromEntries(US_STATES.map((state) => [
        state,
        defaultAiDisclosureRequired(state, now, timezoneForLead(state, null)),
      ])),
      defaults: defaultCampaignConfig(),
    });
  });

  router.get('/voices', async (_req, res) => {
    res.json({ voices: await listCampaignVoices() });
  });

  router.post('/voices/preview', async (req, res) => {
    try {
      const audio = await previewCartesiaVoice({
        voiceId: String(req.body?.voiceId ?? ''),
        text: String(req.body?.text ?? 'Hey, this is Daniel with Don Matthews Design.'),
        speed: Number(req.body?.speed ?? 1),
        emotion: String(req.body?.emotion ?? 'calm'),
        volume: Number(req.body?.volume ?? 1),
        modelId: String(req.body?.modelId ?? ''),
      });
      res.setHeader('Content-Type', audio.contentType);
      res.send(Buffer.from(audio.bytes));
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : 'Preview failed.' });
    }
  });

  router.get('/', async (_req, res) => {
    const campaigns = await listCampaigns();
    res.json({ campaigns });
  });

  router.post('/', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const campaign = await createCampaign(String(req.body?.name ?? 'Web design outreach'));
    res.status(201).json({ campaign });
  });

  router.get('/dnc', async (_req, res) => {
    res.json({ numbers: await listDnc() });
  });

  router.post('/dnc', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const phone = String(req.body?.phone ?? '');
    await addDnc(phone, String(req.body?.reason ?? 'manual'), 'manual');
    res.json({ ok: true });
  });

  router.get('/:id', async (req, res) => {
    const campaign = await getCampaign(req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found.' });
      return;
    }
    const [leads, sessions, events, funnel, agents, liveSessions] = await Promise.all([
      listLeads(campaign.id),
      listSessions(campaign.id),
      listEvents(campaign.id),
      campaignFunnel(campaign.id),
      agentStats(campaign.id),
      listSessions(campaign.id, true),
    ]);
    res.json({
      campaign: { ...campaign, config: campaignConfig(campaign) },
      leads,
      live: liveSessions.filter((row) => !['ended', 'failed'].includes(row.status)).map((row) => ({ ...row, agentMuted: isCallAgentMuted(row.id) })),
      recent: sessions.slice(0, 30),
      events,
      funnel,
      agents,
    });
  });

  router.patch('/:id', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const campaign = await getCampaign(req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found.' });
      return;
    }
    const next = mergeConfig(campaignConfig(campaign), {
      ...(req.body?.config ?? {}),
      offer: req.body?.config?.offer ?? req.body?.offer,
    });
    const updated = await updateCampaign(campaign.id, {
      name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      config: next,
    });
    await reflagLeadsForStates(campaign.id, next.compliance.allowedStates);
    res.json({ campaign: updated ? { ...updated, config: next } : null });
  });

  router.post('/:id/import/preview', async (req, res) => {
    const csv = String(req.body?.csv ?? '');
    const parsed = csvRowsToObjects(parseCampaignCsv(csv));
    const mapping = (req.body?.mapping && typeof req.body.mapping === 'object')
      ? req.body.mapping as Record<string, string | null>
      : suggestColumnMapping(parsed.headers);
    const leads = parsed.records.map((row) => mapLeadRow(row, mapping));
    res.json({ headers: parsed.headers, mapping, sample: leads.slice(0, 5), total: leads.length });
  });

  router.post('/:id/import', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const campaign = await getCampaign(req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found.' });
      return;
    }
    const csv = String(req.body?.csv ?? '');
    const parsed = csvRowsToObjects(parseCampaignCsv(csv));
    const mapping = (req.body?.mapping && typeof req.body.mapping === 'object')
      ? req.body.mapping as Record<string, string | null>
      : suggestColumnMapping(parsed.headers);
    const leads = parsed.records.map((row) => mapLeadRow(row, mapping));
    const result = await importLeads(campaign.id, leads, campaignConfig(campaign).compliance.allowedStates);
    res.json(result);
  });

  router.post('/:id/start', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const campaign = await getCampaign(req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found.' });
      return;
    }
    if (campaign.killSwitch) {
      res.status(409).json({ error: 'Kill switch is on. Turn it off before starting.' });
      return;
    }
    const updated = await updateCampaign(campaign.id, { status: 'running' });
    res.json({ campaign: updated });
  });

  router.post('/:id/pause', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const updated = await updateCampaign(req.params.id, { status: 'paused' });
    res.json({ campaign: updated });
  });

  router.post('/:id/resume', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const campaign = await getCampaign(req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found.' });
      return;
    }
    if (campaign.killSwitch) {
      res.status(409).json({ error: 'Kill switch is on.' });
      return;
    }
    const updated = await updateCampaign(campaign.id, { status: 'running' });
    res.json({ campaign: updated });
  });

  router.post('/:id/kill', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const on = req.body?.on !== false;
    const updated = await updateCampaign(req.params.id, { killSwitch: on, status: on ? 'paused' : undefined });
    res.json({ campaign: updated });
  });

  router.post('/:id/test-call', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    try {
      const session = await startTestCall(req.params.id, String(req.body?.phone ?? ''), String(req.body?.leadId ?? ''));
      res.json({ session });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Test call failed.' });
    }
  });

  router.patch('/:id/leads/:leadId', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const lead = await getLead(req.params.leadId);
    if (!lead || lead.campaignId !== req.params.id) {
      res.status(404).json({ error: 'Lead not found.' });
      return;
    }
    const updated = await patchLead(lead.id, {
      notes: typeof req.body?.notes === 'string' ? req.body.notes : lead.notes,
      outcome: typeof req.body?.outcome === 'string' ? req.body.outcome : lead.outcome,
      followUpAt: req.body?.followUpAt ? new Date(String(req.body.followUpAt)) : lead.followUpAt,
      consentRecorded: typeof req.body?.consentRecorded === 'boolean' ? req.body.consentRecorded : lead.consentRecorded,
      callStatus: typeof req.body?.callStatus === 'string' ? req.body.callStatus : lead.callStatus,
    });
    res.json({ lead: updated });
  });

  // Mounted behind requireAdminAuth, like the other campaign read routes.
  router.get('/:id/qa', async (req, res) => {
    try {
      const campaign = await getCampaign(String(req.params.id));
      if (!campaign) {
        res.status(404).json({ error: 'Campaign not found.' });
        return;
      }
      res.json(await getCampaignQa(campaign.id));
    } catch (error) {
      console.warn('[outbound-qa] read failed', error instanceof Error ? error.name : 'Error');
      res.status(503).json({ error: 'Campaign QA is temporarily unavailable.' });
    }
  });

  router.get('/:id/calls/:callId', async (req, res) => {
    const session = await getSession(req.params.callId);
    if (!session || session.campaignId !== req.params.id) {
      res.status(404).json({ error: 'Call not found.' });
      return;
    }
    res.json({ session });
  });

  router.post('/:id/calls/:callId/join', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    try {
      const role = req.body?.role === 'whisper' || req.body?.role === 'barge' ? req.body.role : 'monitor';
      await joinLiveCall(req.params.callId, role);
      res.json({ ok: true, role });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Join failed.' });
    }
  });

  router.post('/:id/calls/:callId/mute', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    const muted: unknown = req.body?.muted;
    if (typeof muted !== 'boolean') {
      res.status(400).json({ error: 'muted must be a boolean.' });
      return;
    }
    try {
      res.json(await setCallAgentMuted(req.params.id, req.params.callId, muted));
    } catch (error) {
      if (error instanceof AgentMuteError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      console.error('[outbound-campaigns] agent mute failed', error instanceof Error ? error.message : 'error');
      res.status(500).json({ error: 'The mute request could not be fully completed. Check the call status.', muted: isCallAgentMuted(req.params.callId) });
    }
  });

  router.post('/:id/calls/:callId/takeover', async (req, res) => {
    if (!(await requireOperator(req, res))) return;
    try {
      await takeoverCall(req.params.callId);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Takeover failed.' });
    }
  });

  return router;
}
