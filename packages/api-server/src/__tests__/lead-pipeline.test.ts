import { describe, expect, it } from 'vitest';
import {
  assessLeadResearch,
  buildOutreachAngle,
  deriveLeadPipelineState,
  enrichLeadFields,
  inferDecisionMakerFromEmail,
  isGenericOutreachAngle,
} from '../../../core/src/lead-pipeline.js';

/**
 * APEX overhaul Phase 1: decision-maker inference, the computed
 * research-status standard, unique outreach angles, pipeline derivation.
 * Operator rule: jane@company.com means the decision maker is probably
 * Jane — infer it, label it inferred, never leave it pending, and never
 * let inference overwrite or impersonate a verified name.
 */
describe('inferDecisionMakerFromEmail', () => {
  it('infers a first name from a personal mailbox', () => {
    expect(inferDecisionMakerFromEmail('jane@acmehvac.com')).toEqual({
      name: 'Jane', firstName: 'Jane', lastName: null,
      inferred: true, source: 'email-local-part',
    });
  });

  it('infers first and last from dotted/underscored local-parts', () => {
    expect(inferDecisionMakerFromEmail('jane.doe@acmehvac.com')?.name).toBe('Jane Doe');
    expect(inferDecisionMakerFromEmail('jane_doe@acmehvac.com')?.name).toBe('Jane Doe');
    expect(inferDecisionMakerFromEmail('Jane-Doe@acmehvac.com')?.name).toBe('Jane Doe');
  });

  it('rejects generic and role mailboxes', () => {
    for (const local of ['info', 'sales', 'contact', 'office', 'admin', 'support',
      'hello', 'team', 'bookings', 'owner', 'manager', 'service', 'dispatch']) {
      expect(inferDecisionMakerFromEmail(`${local}@acmehvac.com`), local).toBeNull();
    }
  });

  it('rejects initials and business words', () => {
    expect(inferDecisionMakerFromEmail('jdoe@acmehvac.com')).toBeNull();
    expect(inferDecisionMakerFromEmail('j.doe@acmehvac.com')).toBeNull();
    expect(inferDecisionMakerFromEmail('roofing@acme.com')).toBeNull();
    expect(inferDecisionMakerFromEmail('acme.roofing@acme.com')).toBeNull();
  });

  it('handles plus-tags, trailing digits, and junk', () => {
    expect(inferDecisionMakerFromEmail('jane+quotes@acmehvac.com')?.name).toBe('Jane');
    expect(inferDecisionMakerFromEmail('jane2@acmehvac.com')?.name).toBe('Jane');
    expect(inferDecisionMakerFromEmail('not-an-email')).toBeNull();
    expect(inferDecisionMakerFromEmail(null)).toBeNull();
    expect(inferDecisionMakerFromEmail('')).toBeNull();
  });
});

describe('assessLeadResearch — the fully-researched standard', () => {
  it('complete requires verified name with title/source, email, and phone', () => {
    const result = assessLeadResearch({
      decisionMakerName: 'Jane Doe', decisionMakerTitle: 'owner',
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
    });
    expect(result).toEqual({ status: 'complete', missing: [], callReady: true });
  });

  it('an inferred name is partial, never complete', () => {
    const result = assessLeadResearch({
      decisionMakerName: 'Jane', decisionMakerInferred: true,
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
    });
    expect(result.status).toBe('partial');
    expect(result.missing).toContain('verified decision maker (name is inferred from email)');
    expect(result.callReady).toBe(true);
  });

  it('a name with no title or source is not complete', () => {
    const result = assessLeadResearch({
      decisionMakerName: 'Jane Doe',
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
    });
    expect(result.status).toBe('partial');
    expect(result.missing).toContain('decision maker title or source');
  });

  it('nothing reachable is pending', () => {
    expect(assessLeadResearch({}).status).toBe('pending');
  });
});

describe('buildOutreachAngle', () => {
  const lead = {
    companyName: 'Acme HVAC', industry: 'HVAC', city: 'Houston, TX',
    fitReason: 'No after-hours answering on the website.',
    decisionMakerName: 'Jane',
  };

  it('builds an angle unique to the business', () => {
    const angle = buildOutreachAngle({ ...lead, outreachAngle: null });
    expect(angle).toContain('Acme HVAC');
    expect(angle).toContain('Houston, TX');
    expect(angle).toContain('Jane');
    expect(isGenericOutreachAngle(angle)).toBe(false);
  });

  it('replaces generic angles, keeps specific ones', () => {
    expect(buildOutreachAngle({ ...lead, outreachAngle: 'answering-service fit' }))
      .toContain('Acme HVAC');
    const specific = 'Their Google reviews keep mentioning unreturned weekend calls.';
    expect(buildOutreachAngle({ ...lead, outreachAngle: specific })).toBe(specific);
  });

  it('two different businesses never share an angle', () => {
    const a = buildOutreachAngle({ ...lead, outreachAngle: null });
    const b = buildOutreachAngle({
      companyName: 'Bayou Roofing', industry: 'Roofing', city: 'Beaumont, TX',
      fitReason: null, decisionMakerName: null, outreachAngle: null,
    });
    expect(a).not.toBe(b);
  });
});

describe('deriveLeadPipelineState', () => {
  it('advances with what the lead actually has', () => {
    expect(deriveLeadPipelineState({})).toBe('DISCOVERED');
    expect(deriveLeadPipelineState({ website: 'https://acmehvac.com' })).toBe('BASIC_ENRICHMENT');
    expect(deriveLeadPipelineState({ contactEmail: 'info@acmehvac.com' })).toBe('CONTACT_FOUND');
    expect(deriveLeadPipelineState({
      decisionMakerName: 'Jane', decisionMakerInferred: true,
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
    })).toBe('QUALIFIED');
    expect(deriveLeadPipelineState({
      decisionMakerName: 'Jane Doe', decisionMakerTitle: 'owner',
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
      outreachAngle: 'Weekend calls go to voicemail per their own reviews page.',
    })).toBe('CAMPAIGN_READY');
  });

  it('never moves a lead backwards', () => {
    expect(deriveLeadPipelineState({}, 'QUALIFIED')).toBe('QUALIFIED');
  });
});

describe('enrichLeadFields', () => {
  it('jane@company.com stops being decision-maker-pending', () => {
    const result = enrichLeadFields({
      companyName: 'Acme HVAC', industry: 'HVAC', city: 'Houston, TX',
      fitReason: 'No after-hours answering.',
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
      outreachAngle: null,
    });
    expect(result.decisionMakerName).toBe('Jane');
    expect(result.decisionMakerInferred).toBe(true);
    expect(result.contactResearchStatus).toBe('partial');
    expect(result.callReady).toBe(true);
    expect(result.pipelineState).toBe('QUALIFIED');
    expect(result.outreachAngle).toContain('Acme HVAC');
  });

  it('never overwrites a verified name with inference', () => {
    const result = enrichLeadFields({
      companyName: 'Acme HVAC', fitReason: 'fit',
      decisionMakerName: 'Robert Smith', decisionMakerTitle: 'owner',
      contactEmail: 'jane@acmehvac.com', contactPhone: '+17135550100',
      contactSourceUrl: 'https://acmehvac.com/about',
      outreachAngle: 'Their reviews mention unreturned weekend service calls.',
    });
    expect(result.decisionMakerName).toBe('Robert Smith');
    expect(result.decisionMakerInferred).toBe(false);
    expect(result.contactResearchStatus).toBe('complete');
    expect(result.pipelineState).toBe('CAMPAIGN_READY');
  });

  it('generic mailbox infers nobody', () => {
    const result = enrichLeadFields({
      companyName: 'Acme HVAC', fitReason: 'fit',
      contactEmail: 'info@acmehvac.com', outreachAngle: null,
    });
    expect(result.decisionMakerName).toBeNull();
    expect(result.missing).toContain('decision maker name');
  });
});
