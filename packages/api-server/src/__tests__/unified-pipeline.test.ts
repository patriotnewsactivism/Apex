import { describe, expect, it } from 'vitest';
import {
  advanceUnifiedStage,
  companyKey,
  domainKey,
  leadReadyToGraduate,
  sameCompany,
  unifiedStageForDeal,
  unifiedStageForLead,
  unifiedTransitionAllowed,
} from '../../../core/src/crm/unified-pipeline.js';
import { planAtlasImport } from '../../../core/src/crm/atlas-import.js';

describe('unified stage mapping', () => {
  it('maps every lead pipelineState onto the unified pipeline', () => {
    expect(unifiedStageForLead({ pipelineState: 'DISCOVERED' })).toBe('discovered');
    expect(unifiedStageForLead({ pipelineState: 'BASIC_ENRICHMENT' })).toBe('enriched');
    expect(unifiedStageForLead({ pipelineState: 'CONTACT_FOUND' })).toBe('contact_found');
    expect(unifiedStageForLead({ pipelineState: 'QUALIFIED' })).toBe('qualified_lead');
    expect(unifiedStageForLead({ pipelineState: 'DEEP_RESEARCH' })).toBe('deep_research');
    expect(unifiedStageForLead({ pipelineState: 'CAMPAIGN_READY' })).toBe('campaign_ready');
    expect(unifiedStageForLead({ pipelineState: 'nonsense' })).toBe('discovered');
    expect(unifiedStageForLead({ pipelineState: 'CAMPAIGN_READY', status: 'rejected' })).toBe('lost');
  });

  it('maps deals by status first, then board column, then status fallback', () => {
    expect(unifiedStageForDeal({ status: 'won', stagePosition: 1 })).toBe('won');
    expect(unifiedStageForDeal({ status: 'lost', stagePosition: 4 })).toBe('lost');
    expect(unifiedStageForDeal({ status: 'open', stagePosition: 1 })).toBe('qualified_deal');
    expect(unifiedStageForDeal({ status: 'open', stagePosition: 2 })).toBe('proposal');
    expect(unifiedStageForDeal({ status: 'open', stagePosition: 3 })).toBe('negotiation');
    expect(unifiedStageForDeal({ status: 'open', stagePosition: 4 })).toBe('verbal_yes');
    expect(unifiedStageForDeal({ status: 'open', stageName: 'Proposal sent' })).toBe('proposal');
    expect(unifiedStageForDeal({ status: 'proposed' })).toBe('proposal');
    expect(unifiedStageForDeal({ status: 'negotiated' })).toBe('negotiation');
    expect(unifiedStageForDeal({ status: 'stalled' })).toBe('qualified_deal');
  });
});

describe('auto-advance state machine', () => {
  it('advances forward on real events and never regresses', () => {
    expect(advanceUnifiedStage('discovered', 'lead_enriched')).toBe('enriched');
    expect(advanceUnifiedStage('campaign_ready', 'lead_graduated')).toBe('qualified_deal');
    expect(advanceUnifiedStage('qualified_deal', 'proposal_sent')).toBe('proposal');
    // A stale enrichment event cannot pull a deal backwards.
    expect(advanceUnifiedStage('negotiation', 'lead_enriched')).toBe('negotiation');
    expect(advanceUnifiedStage('proposal', 'deal_created')).toBe('proposal');
  });

  it('terminal stages never move; replies are engagement, not a stage', () => {
    expect(advanceUnifiedStage('won', 'deal_lost')).toBe('won');
    expect(advanceUnifiedStage('lost', 'proposal_sent')).toBe('lost');
    expect(advanceUnifiedStage('qualified_deal', 'contact_replied')).toBe('qualified_deal');
    expect(advanceUnifiedStage('qualified_lead', 'lead_rejected')).toBe('lost');
  });

  it('manual moves: deal cards drag within the deal half; lead stages are derived', () => {
    expect(unifiedTransitionAllowed('proposal', 'qualified_deal')).toBe(true);
    expect(unifiedTransitionAllowed('qualified_deal', 'won')).toBe(true);
    expect(unifiedTransitionAllowed('campaign_ready', 'qualified_deal')).toBe(false);
    expect(unifiedTransitionAllowed('won', 'lost')).toBe(false);
  });

  it('graduation needs QUALIFIED or beyond and not rejected', () => {
    expect(leadReadyToGraduate({ pipelineState: 'CONTACT_FOUND' })).toBe(false);
    expect(leadReadyToGraduate({ pipelineState: 'QUALIFIED' })).toBe(true);
    expect(leadReadyToGraduate({ pipelineState: 'CAMPAIGN_READY' })).toBe(true);
    expect(leadReadyToGraduate({ pipelineState: 'CAMPAIGN_READY', status: 'rejected' })).toBe(false);
  });
});

describe('company identity matching', () => {
  it('normalizes domains and company names', () => {
    expect(domainKey('https://www.AcmeRoofing.com/about')).toBe('acmeroofing.com');
    expect(domainKey('acmeroofing.com')).toBe('acmeroofing.com');
    expect(domainKey('not a domain')).toBeNull();
    expect(companyKey('Acme Roofing, Inc.')).toBe('acmeroofing');
    expect(companyKey('ACME ROOFING')).toBe('acmeroofing');
    expect(companyKey('The Smith Group LLC')).toBe('smith');
  });

  it('same business by domain or by name key; different businesses differ', () => {
    expect(sameCompany(
      { name: 'Acme Roofing Inc', website: 'https://acmeroofing.com' },
      { name: 'Acme Roofing', domain: 'acmeroofing.com' },
    )).toBe(true);
    expect(sameCompany({ name: 'Acme Roofing' }, { name: 'Acme Plumbing' })).toBe(false);
    expect(sameCompany(
      { name: 'Acme Roofing', domain: 'acmeroofing.com' },
      { name: 'Acme Roofing', domain: 'other.example.com' },
    )).toBe(false);
  });
});

describe('Atlas import seam (dry-run only)', () => {
  it('normalizes loose Atlas rows and reports unknown columns', () => {
    const plan = planAtlasImport([
      {
        'Full Name': 'Jane Doe', Email: 'jane@acmeroofing.com', Phone: '713-555-0100',
        Company: 'Acme Roofing, Inc.', Website: 'https://www.acmeroofing.com', 'Legacy Score': '9',
      },
      { name: 'Bob Smith', company_name: 'Acme Roofing', email: 'bob@acmeroofing.com' },
      { notes: 'no identity here' },
    ]);
    expect(plan.dryRun).toBe(true);
    expect(plan.considered).toBe(3);
    expect(plan.skipped).toBe(1);
    expect(plan.unknownColumns).toEqual(['Legacy Score', 'notes']);
    const jane = plan.candidates[0];
    expect(jane.firstName).toBe('Jane');
    expect(jane.lastName).toBe('Doe');
    expect(jane.phoneE164).toBe('+17135550100');
    expect(jane.domain).toBe('acmeroofing.com');
    // Both Acme rows collapse to one company in the plan.
    expect(plan.companies).toHaveLength(1);
    expect(plan.companies[0].contacts).toBe(2);
  });

  it('skips rows with no reachable channel and no company, with reason', () => {
    const plan = planAtlasImport([{ name: 'Ghost Person' }]);
    expect(plan.skipped).toBe(1);
    expect(plan.candidates[0].skipReason).toContain('no email, phone, or company');
  });
});
