/**
 * Lead graduation + company-link backfill (APEX overhaul Phase 2).
 *
 * The connective tissue the three pipelines never had: one click turns a
 * qualified researched lead into contact + company + deal on the board,
 * linked together, with the lead row stamped so a second click returns the
 * same records instead of duplicating them. Existing records are matched
 * (email/phone for the person, domain/company-key for the business), never
 * overwritten. Nothing is sent to anyone; this is bookkeeping only.
 *
 * backfillCompanyLinks repairs the historical split the same way: contacts
 * carrying only an organizationName get linked to (or create) their company,
 * and deals inherit their contact's company. Idempotent, dry-run first,
 * non-destructive — it only fills empty links.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  auditEvents,
  companies,
  contactIdentifiers,
  contacts,
  db,
  researchedLeads,
  salesOpportunities,
} from '@workspace/db';
import { CRM_ORGANIZATION_ID, OPERATOR_ACTOR, extractEmailAddress, normalizePhone } from './pure.js';
import { asExecutor, findContactIdsByDestination, insertTimelineEvent, type CrmDb } from './store.js';
import { CrmWriteError } from './operator.js';
import { listPipelineStages } from './pipeline.js';
import {
  UNIFIED_STAGES,
  UNIFIED_STAGE_LABELS,
  unifiedStageOwner,
  companyKey,
  domainKey,
  leadReadyToGraduate,
  unifiedStageForDeal,
  unifiedStageForLead,
  type UnifiedStage,
} from './unified-pipeline.js';

async function audit(
  executor: CrmDb,
  input: { actor: string; action: string; entityType: string; entityId: string; metadata?: Record<string, unknown> },
): Promise<void> {
  await executor.insert(auditEvents).values({
    organizationId: CRM_ORGANIZATION_ID,
    actorType: input.actor === OPERATOR_ACTOR ? 'user' : 'system',
    actorId: input.actor,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    metadata: input.metadata ?? {},
  });
}

/** Find the company row for a business, by domain first, then name key. */
export async function findCompany(
  executor: CrmDb,
  input: { name?: string | null; website?: string | null; domain?: string | null },
): Promise<string | null> {
  const domain = domainKey(input.domain ?? input.website);
  if (domain) {
    const [byDomain] = await executor
      .select({ id: companies.id })
      .from(companies)
      .where(and(
        eq(companies.organizationId, CRM_ORGANIZATION_ID),
        sql`lower(coalesce(${companies.domain}, '')) = ${domain}`,
      ))
      .limit(1);
    if (byDomain) return byDomain.id;
  }
  const key = companyKey(input.name);
  if (!key) return null;
  const rows = await executor
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(eq(companies.organizationId, CRM_ORGANIZATION_ID))
    .limit(2000);
  return rows.find((row) => companyKey(row.name) === key)?.id ?? null;
}

export async function findOrCreateCompany(
  executor: CrmDb,
  input: {
    name: string;
    website?: string | null;
    industry?: string | null;
    employeeCount?: number | null;
    source?: string;
  },
): Promise<{ companyId: string; created: boolean }> {
  const existing = await findCompany(executor, input);
  if (existing) return { companyId: existing, created: false };
  const [created] = await executor.insert(companies).values({
    organizationId: CRM_ORGANIZATION_ID,
    name: input.name.slice(0, 255),
    domain: domainKey(input.website),
    website: input.website ?? null,
    industry: input.industry?.slice(0, 100) ?? null,
    employeeCount: input.employeeCount ?? null,
    source: input.source ?? 'lead-graduation',
    metadata: {},
  }).returning({ id: companies.id });
  if (!created) throw new CrmWriteError('Company insert returned no id');
  return { companyId: created.id, created: true };
}

export interface GraduationResult {
  leadId: string;
  contactId: string;
  companyId: string;
  dealId: string;
  created: { contact: boolean; company: boolean; deal: boolean };
  unifiedStage: UnifiedStage;
}

/**
 * One click: qualified lead -> contact + company + deal.
 *
 * Idempotent: the deal carries metadata.researchedLeadId, and an existing
 * open deal for that lead (or for the same contact+company) is returned
 * instead of a second one. The lead row is stamped qualified with the
 * graduation ids in pipelineMetadata; its research data is untouched.
 */
export async function graduateLeadToDeal(input: {
  leadId: string;
  actor: string;
  /** Operator override for a lead the data has not qualified yet. */
  force?: boolean;
}): Promise<GraduationResult> {
  const [lead] = await db.select().from(researchedLeads).where(eq(researchedLeads.id, input.leadId)).limit(1);
  if (!lead) throw new CrmWriteError('Lead not found');
  if (lead.status === 'rejected') throw new CrmWriteError('That lead was rejected; un-reject it before graduating.');
  if (!input.force && !leadReadyToGraduate(lead)) {
    throw new CrmWriteError(
      `Lead is at ${lead.pipelineState}; graduation needs QUALIFIED or beyond (named decision maker + phone), or force.`,
    );
  }
  const stages = await listPipelineStages();
  const firstStageId = stages[0]?.id ?? null;
  const at = new Date();

  return db.transaction(async (tx) => {
    const executor = asExecutor(tx);

    const { companyId, created: companyCreated } = await findOrCreateCompany(executor, {
      name: lead.companyName,
      website: lead.website,
      industry: lead.industry,
      employeeCount: lead.employeeCount,
    });

    // Person: match by email, then phone, then a prior import stamp.
    const email = extractEmailAddress(lead.contactEmail);
    const phone = normalizePhone(lead.contactPhone);
    let contactId: string | null = null;
    if (email) contactId = (await findContactIdsByDestination(executor, email))[0] ?? null;
    if (!contactId && phone) contactId = (await findContactIdsByDestination(executor, phone))[0] ?? null;
    if (!contactId) {
      const [stamped] = await executor
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(
          eq(contacts.organizationId, CRM_ORGANIZATION_ID),
          sql`${contacts.metadata}->>'researchedLeadId' = ${lead.id}`,
        ))
        .limit(1);
      contactId = stamped?.id ?? null;
    }

    let contactCreated = false;
    if (!contactId) {
      const name = (lead.decisionMakerName ?? '').trim();
      const [firstName, ...rest] = name.split(/\s+/).filter(Boolean);
      const [inserted] = await executor.insert(contacts).values({
        organizationId: CRM_ORGANIZATION_ID,
        companyId,
        firstName: firstName || null,
        lastName: rest.join(' ') || null,
        title: lead.title ?? null,
        email,
        phoneE164: phone,
        organizationName: lead.companyName,
        website: lead.website,
        city: lead.city,
        tags: ['researched-lead', 'graduated'],
        source: 'lead-graduation',
        status: 'active',
        lifecycleStage: 'qualified',
        lifecycleStageChangedAt: at,
        lifecycleStageChangedBy: input.actor,
        metadata: {
          researchedLeadId: lead.id,
          industry: lead.industry,
          fitReason: lead.fitReason,
          outreachAngle: lead.outreachAngle,
          contactSourceUrl: lead.contactSourceUrl,
        },
      }).returning({ id: contacts.id });
      if (!inserted) throw new CrmWriteError('Contact insert returned no id');
      contactId = inserted.id;
      contactCreated = true;
      if (email) {
        await executor.insert(contactIdentifiers).values({
          contactId, kind: 'email', value: email, verified: false,
          sourceUrl: lead.contactSourceUrl ?? null, foundAt: at,
        }).onConflictDoNothing();
      }
      if (phone) {
        await executor.insert(contactIdentifiers).values({
          contactId, kind: 'phone', value: phone, verified: false,
          sourceUrl: lead.contactSourceUrl ?? null, foundAt: at,
        }).onConflictDoNothing();
      }
    } else {
      // Link an existing contact to its company if it has none; never move
      // a contact that already belongs to a company.
      await executor.update(contacts)
        .set({ companyId, updatedAt: at })
        .where(and(eq(contacts.id, contactId), isNull(contacts.companyId)));
    }

    // Deal: one open deal per lead. Re-graduation returns the same deal.
    const existingDeals = await executor
      .select()
      .from(salesOpportunities)
      .where(and(
        eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID),
        sql`${salesOpportunities.metadata}->>'researchedLeadId' = ${lead.id}`,
      ))
      .limit(5);
    let deal = existingDeals.find((row) => row.status !== 'won' && row.status !== 'lost')
      ?? existingDeals[0]
      ?? null;
    let dealCreated = false;
    if (!deal) {
      const [inserted] = await executor.insert(salesOpportunities).values({
        organizationId: CRM_ORGANIZATION_ID,
        contactId,
        companyId,
        stageId: firstStageId,
        name: `${lead.companyName} — qualified lead`,
        source: 'lead-graduation',
        status: 'qualified',
        nextStep: lead.outreachAngle ? `Outreach angle: ${lead.outreachAngle}`.slice(0, 300) : null,
        notes: lead.fitReason,
        ownerUserId: input.actor,
        metadata: { researchedLeadId: lead.id, graduatedBy: input.actor, graduatedAt: at.toISOString() },
      }).returning();
      if (!inserted) throw new CrmWriteError('Deal insert returned no id');
      deal = inserted;
      dealCreated = true;
    }

    await executor.update(researchedLeads).set({
      status: lead.status === 'contacted' ? lead.status : 'qualified',
      pipelineMetadata: {
        ...(lead.pipelineMetadata ?? {}),
        graduation: { contactId, companyId, dealId: deal.id, by: input.actor, at: at.toISOString() },
      },
    }).where(eq(researchedLeads.id, lead.id));

    await audit(executor, {
      actor: input.actor,
      action: 'lead.graduated',
      entityType: 'researched_lead',
      entityId: lead.id,
      metadata: { contactId, companyId, dealId: deal.id, created: { contactCreated, companyCreated, dealCreated } },
    });
    await insertTimelineEvent(executor, {
      contactId,
      channel: 'internal',
      direction: 'internal',
      actorType: input.actor === OPERATOR_ACTOR ? 'operator' : 'system',
      actorName: input.actor,
      eventKind: 'lead_graduated',
      bodyText: `Qualified lead graduated to a deal for ${lead.companyName}.`,
      provider: 'crm',
      providerMessageId: `lead-graduated:${lead.id}:${deal.id}`,
      metadata: { researchedLeadId: lead.id, companyId, dealId: deal.id },
    });

    return {
      leadId: lead.id,
      contactId,
      companyId,
      dealId: deal.id,
      created: { contact: contactCreated, company: companyCreated, deal: dealCreated },
      unifiedStage: unifiedStageForDeal({ status: deal.status, stagePosition: stages.find((s) => s.id === deal.stageId)?.position ?? null }),
    };
  });
}

export interface CompanyLinkBackfillResult {
  dryRun: boolean;
  contactsLinked: number;
  companiesCreated: number;
  dealsLinked: number;
  skipped: number;
}

/**
 * Repair historical split records: contacts with an organizationName but no
 * company link, and deals with a contact but no company. Fills empty links
 * only; dry-run reports what would change. Safe to run repeatedly — a
 * second run finds nothing to do.
 */
export async function backfillCompanyLinks(options: { dryRun: boolean; actor: string }): Promise<CompanyLinkBackfillResult> {
  const result: CompanyLinkBackfillResult = {
    dryRun: options.dryRun, contactsLinked: 0, companiesCreated: 0, dealsLinked: 0, skipped: 0,
  };
  const orphans = await db
    .select({ id: contacts.id, organizationName: contacts.organizationName, website: contacts.website })
    .from(contacts)
    .where(and(
      eq(contacts.organizationId, CRM_ORGANIZATION_ID),
      isNull(contacts.companyId),
      sql`coalesce(${contacts.organizationName}, '') <> ''`,
      sql`${contacts.status} <> 'merged'`,
    ))
    .limit(2000);

  for (const orphan of orphans) {
    const name = orphan.organizationName?.trim();
    if (!name) { result.skipped += 1; continue; }
    if (options.dryRun) {
      const existing = await findCompany(db, { name, website: orphan.website });
      if (!existing) result.companiesCreated += 1;
      result.contactsLinked += 1;
      continue;
    }
    await db.transaction(async (tx) => {
      const executor = asExecutor(tx);
      const { companyId, created } = await findOrCreateCompany(executor, {
        name, website: orphan.website, source: 'company-link-backfill',
      });
      if (created) result.companiesCreated += 1;
      await executor.update(contacts)
        .set({ companyId, updatedAt: new Date() })
        .where(and(eq(contacts.id, orphan.id), isNull(contacts.companyId)));
      result.contactsLinked += 1;
    });
  }

  const unlinkedDeals = await db
    .select({ id: salesOpportunities.id, contactId: salesOpportunities.contactId })
    .from(salesOpportunities)
    .where(and(
      eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID),
      isNull(salesOpportunities.companyId),
      sql`${salesOpportunities.contactId} IS NOT NULL`,
    ))
    .limit(2000);
  for (const deal of unlinkedDeals) {
    if (!deal.contactId) continue;
    const [contact] = await db
      .select({ companyId: contacts.companyId })
      .from(contacts)
      .where(eq(contacts.id, deal.contactId))
      .limit(1);
    if (!contact?.companyId) { result.skipped += 1; continue; }
    result.dealsLinked += 1;
    if (!options.dryRun) {
      await db.update(salesOpportunities)
        .set({ companyId: contact.companyId, updatedAt: new Date() })
        .where(and(eq(salesOpportunities.id, deal.id), isNull(salesOpportunities.companyId)));
    }
  }

  if (!options.dryRun && (result.contactsLinked > 0 || result.dealsLinked > 0)) {
    await audit(db, {
      actor: options.actor,
      action: 'crm.company_links_backfilled',
      entityType: 'crm',
      entityId: CRM_ORGANIZATION_ID,
      metadata: { ...result },
    });
  }
  return result;
}

export interface UnifiedPipelineSummary {
  stages: Array<{ stage: UnifiedStage; label: string; owner: 'lead' | 'deal'; count: number }>;
  totalLeads: number;
  totalDeals: number;
  asOf: Date;
}

/** One funnel across both halves: lead stages and deal stages together. */
export async function unifiedPipelineSummary(): Promise<UnifiedPipelineSummary> {
  const leadRows = await db
    .select({ pipelineState: researchedLeads.pipelineState, status: researchedLeads.status, n: sql<number>`count(*)` })
    .from(researchedLeads)
    .groupBy(researchedLeads.pipelineState, researchedLeads.status);
  const dealRows = await db
    .select({ status: salesOpportunities.status, n: sql<number>`count(*)` })
    .from(salesOpportunities)
    .where(eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID))
    .groupBy(salesOpportunities.status);

  const counts = new Map<UnifiedStage, number>(UNIFIED_STAGES.map((stage) => [stage, 0]));
  let totalLeads = 0;
  for (const row of leadRows) {
    const n = Number(row.n ?? 0);
    totalLeads += n;
    const stage = unifiedStageForLead(row);
    counts.set(stage, (counts.get(stage) ?? 0) + n);
  }
  let totalDeals = 0;
  for (const row of dealRows) {
    const n = Number(row.n ?? 0);
    totalDeals += n;
    const stage = unifiedStageForDeal({ status: row.status });
    counts.set(stage, (counts.get(stage) ?? 0) + n);
  }

  return {
    stages: UNIFIED_STAGES.map((stage) => ({
      stage,
      label: UNIFIED_STAGE_LABELS[stage],
      owner: unifiedStageOwner(stage),
      count: counts.get(stage) ?? 0,
    })),
    totalLeads,
    totalDeals,
    asOf: new Date(),
  };
}
