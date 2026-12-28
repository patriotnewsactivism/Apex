// ─── Revenue Operations Schema ────────────────────────────────────────────────
// Extension to the core APEX schema for revenue operations functionality.
// See APEX_CHARTER.md and the full spec for domain model details.
//
// This file adds tables for:
// - Provider connections (encrypted credentials)
// - Companies and contacts (with consent/suppression)
// - Campaigns, sequences, and enrollments
// - Interactions (unified timeline)
// - Calls (full call tracking)
// - Missions (plans, steps, task runs)
// - Calendar (meetings, availability)
// - Pipeline (stages, opportunities)
// - Knowledge (sources, documents, chunks)
// - Audit log
// - Budget ledger (usage_ledger)
//
// NOTE: This is a schema extension. Existing tables (projects, goals, tasks,
// approvals, etc.) are reused where possible. See AGENTS.md for the D1 decision:
// missions are a new KIND of APEX goal with mission payload in goal.result,
// NOT a separate missions table.

import {
  pgTable,
  text,
  integer,
  real,
  timestamp,
  jsonb,
  boolean,
  uuid,
  uniqueIndex,
  index,
  primaryKey,
  varchar,
  numeric,
  customType,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { projects, goals } from './schema.js';

/** Postgres tsvector. Maintained by triggers in the CRM migration, not by app updates. */
export const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

// ═══════════════════════════════════════════════════════════════════════════════
// PROVIDER CONNECTIONS
// ═══════════════════════════════════════════════════════════════════════════════
// Encrypted credential storage for external provider connections (Telnyx, Google,
// Microsoft, HubSpot, etc.). Credentials are encrypted at rest using the app's
// encryption key (derived from APEX_ENCRYPTION_KEY env var).

export const providerConnections = pgTable('provider_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  provider: text('provider').notNull(), // telnyx | google | microsoft | hubspot | ghl | pipedrive | salesforce
  type: text('type').notNull(), // telephony | email | calendar | crm | ai | enrichment
  name: text('name').notNull(),
  encryptedCredentials: jsonb('encrypted_credentials').$type<Record<string, unknown>>().notNull(),
  externalAccountId: text('external_account_id'),
  status: text('status').notNull().default('connected'), // connected | degraded | disconnected | error
  configuration: jsonb('configuration').$type<Record<string, unknown>>().notNull().default({}),
  lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true }),
  lastError: jsonb('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgProviderTypeUnique: uniqueIndex('provider_connections_org_provider_type_unique')
    .on(table.organizationId, table.provider, table.type),
  statusIdx: index('provider_connections_status_idx').on(table.status),
}));

export const providerConnectionRelations = relations(providerConnections, ({ one }) => ({
  organization: one(projects, { fields: [providerConnections.organizationId], references: [projects.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// COMPANIES
// ═══════════════════════════════════════════════════════════════════════════════

export const companies = pgTable('companies', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  name: varchar('name', { length: 255 }).notNull(),
  domain: varchar('domain', { length: 255 }),
  website: text('website'),
  industry: varchar('industry', { length: 100 }),
  employeeCount: integer('employee_count'),
  estimatedRevenue: numeric('estimated_revenue', { precision: 12, scale: 2 }),
  address: jsonb('address'),
  linkedinUrl: text('linkedin_url'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  source: text('source'), // apollo | linkedin | manual | enrichment
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('companies_organization_id_idx').on(table.organizationId),
  domainIdx: index('companies_domain_idx').on(table.domain),
  nameIdx: index('companies_name_idx').on(table.name),
  industryIdx: index('companies_industry_idx').on(table.industry),
}));

export const companyRelations = relations(companies, ({ one, many }) => ({
  organization: one(projects, { fields: [companies.organizationId], references: [projects.id] }),
  contacts: many(contacts),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CONTACTS (refactored from researchedLeads where applicable)
// ═══════════════════════════════════════════════════════════════════════════════
// Note: researchedLeads remains for backward compatibility during migration.
// New revenue operations code uses contacts.

export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  companyId: uuid('company_id'), // companies.id
  firstName: varchar('first_name', { length: 100 }),
  lastName: varchar('last_name', { length: 100 }),
  title: varchar('title', { length: 200 }),
  email: varchar('email', { length: 255 }),
  phoneE164: varchar('phone_e164', { length: 20 }),
  phoneType: text('phone_type'), // mobile | landline | voip | unknown
  timezone: varchar('timezone', { length: 50 }),
  location: jsonb('location'),
  source: text('source'), // research | import | enrichment | manual
  status: text('status').notNull().default('active'), // active | suppressed | archived
  /**
   * Where the person is in the relationship: prospect | lead | qualified |
   * client | churned. Separate from `status`, which is the record state (a
   * merged or suppressed record). Only the operator moves this, and every move
   * writes an audit row plus a timeline row.
   */
  lifecycleStage: text('lifecycle_stage').notNull().default('prospect'),
  lifecycleStageChangedAt: timestamp('lifecycle_stage_changed_at', { withTimezone: true }),
  lifecycleStageChangedBy: text('lifecycle_stage_changed_by'),
  /** Display organization when the contact is not linked to a companies row (newsrooms, outlets). */
  organizationName: text('organization_name'),
  website: text('website'),
  socialHandles: jsonb('social_handles').$type<Record<string, string>>().notNull().default({}),
  city: varchar('city', { length: 120 }),
  state: varchar('state', { length: 80 }),
  tags: text('tags').array().notNull().default(sql`ARRAY[]::text[]`),
  notes: text('notes'),
  ownerBot: text('owner_bot'),
  doNotContact: boolean('do_not_contact').notNull().default(false),
  doNotContactReason: text('do_not_contact_reason'),
  doNotContactSetBy: text('do_not_contact_set_by'),
  doNotContactSetAt: timestamp('do_not_contact_set_at', { withTimezone: true }),
  lastContactedAt: timestamp('last_contacted_at', { withTimezone: true }),
  lastReplyAt: timestamp('last_reply_at', { withTimezone: true }),
  nextFollowUpAt: timestamp('next_follow_up_at', { withTimezone: true }),
  followUpPaused: boolean('follow_up_paused').notNull().default(false),
  /** Maintained by crm_contacts_search_vector_refresh. Do not write from application code. */
  searchVector: tsvector('search_vector'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('contacts_organization_id_idx').on(table.organizationId),
  companyIdIdx: index('contacts_company_id_idx').on(table.companyId),
  lifecycleStageIdx: index('contacts_lifecycle_stage_idx').on(table.organizationId, table.lifecycleStage),
  emailPartialUnique: uniqueIndex('contacts_email_unique')
    .on(table.organizationId, table.email)
    .where(sql`${table.email} IS NOT NULL`),
  phonePartialUnique: uniqueIndex('contacts_phone_unique')
    .on(table.organizationId, table.phoneE164)
    .where(sql`${table.phoneE164} IS NOT NULL`),
}));

export const contactRelations = relations(contacts, ({ one }) => ({
  organization: one(projects, { fields: [contacts.organizationId], references: [projects.id] }),
  company: one(companies, { fields: [contacts.companyId], references: [companies.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CONSENT RECORDS
// ═══════════════════════════════════════════════════════════════════════════════

export const consentRecords = pgTable('consent_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  contactId: uuid('contact_id').notNull(), // contacts.id
  channel: text('channel').notNull(), // phone | sms | email
  status: text('status').notNull().default('unknown'), // unknown | granted | denied | revoked
  consentType: text('consent_type'), // explicit | implied | transactional
  scope: text('scope'), // marketing | sales | support
  source: text('source'), // web_form | phone | email | manual
  evidence: jsonb('evidence'), // form submission id, timestamp, ip, etc.
  grantedAt: timestamp('granted_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgContactChannelUnique: uniqueIndex('consent_records_org_contact_channel_unique')
    .on(table.organizationId, table.contactId, table.channel),
  statusIdx: index('consent_records_status_idx').on(table.status),
}));

export const consentRelations = relations(consentRecords, ({ one }) => ({
  organization: one(projects, { fields: [consentRecords.organizationId], references: [projects.id] }),
  contact: one(contacts, { fields: [consentRecords.contactId], references: [contacts.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// AI CALL CONSENTS (signed agreements to AI sales calls)
// ═══════════════════════════════════════════════════════════════════════════════
// One row per signed form, with the exact wording the person saw. Evidence is
// write-once and rows are never deleted (triggers in 20261227_ai_call_consent.sql).
// The send safeguard refuses an AI sales call without a valid row for the number;
// consent_records above stays the per-channel summary.

export const aiCallConsents = pgTable('ai_call_consents', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  contactId: uuid('contact_id').notNull(), // contacts.id
  phoneE164: varchar('phone_e164', { length: 20 }).notNull(),
  fullName: text('full_name').notNull(),
  signature: text('signature').notNull(),
  businessName: text('business_name').notNull(),
  email: text('email').notNull(),
  timezone: text('timezone').notNull(),
  sellerName: text('seller_name').notNull(),
  disclosureVersion: text('disclosure_version').notNull(),
  disclosureText: text('disclosure_text').notNull(),
  disclosureSha256: text('disclosure_sha256').notNull(),
  emailOptIn: boolean('email_opt_in').notNull().default(false),
  pageUrl: text('page_url').notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  source: text('source').notNull().default('web'), // email | ad | web
  campaign: text('campaign'),
  emailSendId: text('email_send_id'), // email_sends.id when the form was opened from an email
  leadId: text('lead_id'), // researched_leads.id
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedReason: text('revoked_reason'),
  revokedBy: text('revoked_by'),
  callJobId: text('call_job_id'), // send_jobs.id staged from this agreement
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  phoneIdx: index('ai_call_consents_phone_idx').on(table.phoneE164, table.grantedAt.desc()),
  contactIdx: index('ai_call_consents_contact_idx').on(table.contactId),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// NEWSROOM CALLS (Marcus Cole and Hank Vance)
// ═══════════════════════════════════════════════════════════════════════════════
// One row per person the operator marked as OK to call, with the words of the
// tap. Write-once, never deleted, and revoked by any opt-out (triggers in
// 20261228_newsroom_calls.sql). See docs/NEWSROOM_CALLS.md.

export const newsroomCallOks = pgTable('newsroom_call_oks', {
  id: uuid('id').primaryKey().defaultRandom(),
  phoneE164: varchar('phone_e164', { length: 20 }).notNull(),
  personName: text('person_name'),
  basis: text('basis').notNull(), // gave_or_said | written
  note: text('note'),
  wordingVersion: text('wording_version').notNull(),
  wordingText: text('wording_text').notNull(),
  timezones: text('timezones').notNull(),
  source: text('source').notNull(), // single | list
  recordedBy: text('recorded_by').notNull(),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedReason: text('revoked_reason'),
}, (table) => ({
  phoneIdx: index('newsroom_call_oks_phone_idx').on(table.phoneE164, table.grantedAt.desc()),
}));

export const newsroomCallCampaigns = pgTable('newsroom_call_campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  caller: text('caller').notNull(), // marcus | hank
  callType: text('call_type').notNull(),
  opening: text('opening').notNull(),
  brief: text('brief').notNull(),
  status: text('status').notNull().default('ready'), // ready | running | paused | stopped | done
  statusNote: text('status_note'),
  sendJobId: text('send_job_id'), // send_jobs.id
  atOnce: integer('at_once').notNull(),
  maxMinutes: integer('max_minutes').notNull(),
  capCents: integer('cap_cents').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const newsroomCalls = pgTable('newsroom_calls', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id'), // newsroom_call_campaigns.id; null for a single call
  okId: uuid('ok_id').notNull(), // newsroom_call_oks.id
  sendJobId: text('send_job_id'),
  caller: text('caller').notNull(),
  callType: text('call_type').notNull(),
  personName: text('person_name'),
  phoneE164: varchar('phone_e164', { length: 20 }).notNull(),
  opening: text('opening').notNull(),
  brief: text('brief').notNull(),
  maxMinutes: integer('max_minutes').notNull(),
  status: text('status').notNull().default('queued'),
  note: text('note'), // why it was blocked, failed or put off, in plain words
  notBefore: timestamp('not_before', { withTimezone: true }),
  providerCallId: text('provider_call_id'),
  providerAccountId: text('provider_account_id'),
  conversationId: text('conversation_id'),
  dialedAt: timestamp('dialed_at', { withTimezone: true }),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  seconds: integer('seconds'),
  /** Longest it could cost while running, then the estimate once it ends. */
  costCents: integer('cost_cents').notNull().default(0),
  optedOut: boolean('opted_out').notNull().default(false),
  summary: text('summary'),
  transcript: jsonb('transcript').$type<Array<{ who: 'caller' | 'person'; text: string }>>(),
  transcriptTries: integer('transcript_tries').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  campaignIdx: index('newsroom_calls_campaign_idx').on(table.campaignId, table.status),
  phoneIdx: index('newsroom_calls_phone_idx').on(table.phoneE164, table.dialedAt),
  recentIdx: index('newsroom_calls_recent_idx').on(table.createdAt.desc()),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// SUPPRESSIONS (cross-channel DNC)
// ═══════════════════════════════════════════════════════════════════════════════
// Supersedes emailSuppressions for cross-channel suppression.

export const suppressions = pgTable('suppressions', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  contactId: uuid('contact_id'), // contacts.id (nullable for email/phone-only suppressions)
  email: varchar('email', { length: 255 }),
  phoneE164: varchar('phone_e164', { length: 20 }),
  channel: text('channel').notNull(), // phone | sms | email | all
  reason: text('reason').notNull(), // opt_out | dnc | bounced | complaint | manual | legal
  source: text('source'), // webhook | manual | automated
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  /**
   * A lifted opt-out. The row is never deleted — the opt-out happened — but a
   * row with lifted_at set no longer blocks a send on that channel. Only the
   * operator can lift one, and the lift writes an audit row plus a timeline row.
   */
  liftedAt: timestamp('lifted_at', { withTimezone: true }),
  liftedBy: text('lifted_by'),
  liftReason: text('lift_reason'),
}, (table) => ({
  orgChannelUnique: uniqueIndex('suppressions_org_channel_unique')
    .on(table.organizationId, table.channel)
    .where(sql`${table.contactId} IS NULL AND ${table.email} IS NULL AND ${table.phoneE164} IS NULL`),
  contactIdIdx: index('suppressions_contact_id_idx').on(table.contactId),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CAMPAIGNS (refactored from leadCampaigns/emailCampaigns pattern)
// ═══════════════════════════════════════════════════════════════════════════════
// Note: leadCampaigns and emailCampaigns remain for backward compatibility.
// New revenue operations uses campaigns with sequences.

export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  missionId: text('mission_id'), // goals.id (D1: mission = goal)
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  status: text('status').notNull().default('draft'), // draft | validating | ready | active | paused | completed | cancelled
  audienceFilter: jsonb('audience_filter').$type<Record<string, unknown>>(),
  dailyLimits: jsonb('daily_limits').$type<Record<string, unknown>>().notNull().default({}),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (table) => ({
  orgIdIdx: index('campaigns_organization_id_idx').on(table.organizationId),
  missionIdIdx: index('campaigns_mission_id_idx').on(table.missionId),
  statusIdx: index('campaigns_status_idx').on(table.status),
}));

export const campaignRelations = relations(campaigns, ({ one, many }) => ({
  organization: one(projects, { fields: [campaigns.organizationId], references: [projects.id] }),
  mission: one(goals, { fields: [campaigns.missionId], references: [goals.id] }),
  sequences: many(sequences),
  enrollments: many(campaignEnrollments),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// SEQUENCES
// ═══════════════════════════════════════════════════════════════════════════════

export const sequences = pgTable('sequences', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').notNull(), // campaigns.id
  name: varchar('name', { length: 200 }).notNull(),
  version: integer('version').notNull().default(1),
  status: text('status').notNull().default('draft'), // draft | active | paused | completed
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  campaignIdIdx: index('sequences_campaign_id_idx').on(table.campaignId),
}));

export const sequenceRelations = relations(sequences, ({ one, many }) => ({
  campaign: one(campaigns, { fields: [sequences.campaignId], references: [campaigns.id] }),
  steps: many(sequenceSteps),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// SEQUENCE STEPS
// ═══════════════════════════════════════════════════════════════════════════════

export const sequenceSteps = pgTable('sequence_steps', {
  id: uuid('id').primaryKey().defaultRandom(),
  sequenceId: uuid('sequence_id').notNull(), // sequences.id
  position: integer('position').notNull(),
  channel: text('channel').notNull(), // email | phone | sms | task
  delaySeconds: integer('delay_seconds').notNull().default(0),
  condition: jsonb('condition'), // json logic for when this step applies
  templateId: uuid('template_id'), // reference to email/sms template
  configuration: jsonb('configuration').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  sequenceIdIdx: index('sequence_steps_sequence_id_idx').on(table.sequenceId),
  sequencePositionUnique: uniqueIndex('sequence_steps_sequence_position_unique')
    .on(table.sequenceId, table.position),
}));

export const sequenceStepRelations = relations(sequenceSteps, ({ one }) => ({
  sequence: one(sequences, { fields: [sequenceSteps.sequenceId], references: [sequences.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CAMPAIGN ENROLLMENTS
// ═══════════════════════════════════════════════════════════════════════════════

export const campaignEnrollments = pgTable('campaign_enrollments', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  campaignId: uuid('campaign_id').notNull(), // campaigns.id
  contactId: uuid('contact_id').notNull(), // contacts.id
  status: text('status').notNull().default('pending'), // pending | active | waiting | responded | qualified | booked | suppressed | disqualified | completed | failed
  currentStepId: uuid('current_step_id'), // sequence_steps.id
  nextActionAt: timestamp('next_action_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  stopReason: text('stop_reason'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgCampaignContactUnique: uniqueIndex('campaign_enrollments_org_campaign_contact_unique')
    .on(table.organizationId, table.campaignId, table.contactId),
  campaignIdIdx: index('campaign_enrollments_campaign_id_idx').on(table.campaignId),
  contactIdIdx: index('campaign_enrollments_contact_id_idx').on(table.contactId),
  statusIdx: index('campaign_enrollments_status_idx').on(table.status),
}));

export const campaignEnrollmentRelations = relations(campaignEnrollments, ({ one }) => ({
  organization: one(projects, { fields: [campaignEnrollments.organizationId], references: [projects.id] }),
  campaign: one(campaigns, { fields: [campaignEnrollments.campaignId], references: [campaigns.id] }),
  contact: one(contacts, { fields: [campaignEnrollments.contactId], references: [contacts.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// OUTREACH STRATEGIES
// ═══════════════════════════════════════════════════════════════════════════════
// One durable, auditable strategy per prospect and campaign. This is the
// bridge between qualification and execution: every touch can use the same
// approved pain hypothesis, value proposition, and personalization facts.

export const outreachStrategies = pgTable('outreach_strategies', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  campaignId: uuid('campaign_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  enrollmentId: uuid('enrollment_id'),
  version: integer('version').notNull().default(1),
  status: text('status').notNull().default('ready'), // draft | ready | active | retired
  objective: text('objective').notNull(),
  painHypothesis: text('pain_hypothesis').notNull(),
  valueProposition: text('value_proposition').notNull(),
  openingAngle: text('opening_angle').notNull(),
  channelOrder: jsonb('channel_order').$type<string[]>().notNull().default([]),
  personalization: jsonb('personalization').$type<Record<string, unknown>>().notNull().default({}),
  qualificationCriteria: jsonb('qualification_criteria').$type<string[]>().notNull().default([]),
  nextBestAction: text('next_best_action').notNull(),
  confidence: real('confidence').notNull().default(0.5),
  source: text('source').notNull().default('deterministic'), // deterministic | llm | human
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgCampaignContactUnique: uniqueIndex('outreach_strategies_org_campaign_contact_unique')
    .on(table.organizationId, table.campaignId, table.contactId),
  contactIdx: index('outreach_strategies_contact_id_idx').on(table.contactId),
  campaignIdx: index('outreach_strategies_campaign_id_idx').on(table.campaignId),
  statusIdx: index('outreach_strategies_status_idx').on(table.status),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// SEQUENCE STEP EXECUTIONS
// ═══════════════════════════════════════════════════════════════════════════════
// Durable idempotency ledger for the workforce loop. Enrollment metadata is
// useful context, but it cannot safely answer "did this exact step run?" when
// two workers race or a process dies between the provider call and the update.

export const sequenceStepExecutions = pgTable('sequence_step_executions', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  enrollmentId: uuid('enrollment_id').notNull(),
  stepId: uuid('step_id').notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 255 }).notNull(),
  status: text('status').notNull().default('queued'), // queued | running | awaiting_approval | succeeded | failed | skipped
  attemptCount: integer('attempt_count').notNull().default(0),
  interactionId: uuid('interaction_id'),
  result: jsonb('result').$type<Record<string, unknown>>(),
  error: text('error'),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  idempotencyUnique: uniqueIndex('sequence_step_executions_idempotency_unique').on(table.idempotencyKey),
  enrollmentStepUnique: uniqueIndex('sequence_step_executions_enrollment_step_unique')
    .on(table.organizationId, table.enrollmentId, table.stepId),
  dueIdx: index('sequence_step_executions_due_idx').on(table.status, table.scheduledAt),
  enrollmentIdx: index('sequence_step_executions_enrollment_id_idx').on(table.enrollmentId),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// INTERACTIONS (unified timeline - supersedes scattered logs/sms/email records)
// ═══════════════════════════════════════════════════════════════════════════════
// Note: Existing logs, smsMessages, emailSends remain for backward compatibility.
// New interactions are written to this table for Lead 360 timeline.

export const interactions = pgTable('interactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  missionId: text('mission_id'), // goals.id
  campaignId: uuid('campaign_id'), // campaigns.id
  contactId: uuid('contact_id'), // contacts.id
  companyId: uuid('company_id'), // companies.id
  channel: text('channel').notNull(), // phone | sms | email | calendar | web | internal
  direction: text('direction').notNull(), // inbound | outbound | internal
  type: text('type'), // call | email | sms | meeting | note | voicemail | callback
  provider: text('provider'), // telnyx | resend | google | manual
  externalId: text('external_id'), // provider's id for this interaction
  status: text('status'), // queued | sent | delivered | answered | completed | failed | responded
  subject: varchar('subject', { length: 500 }),
  bodySummary: text('body_summary'), // short summary; full text lives in body_text / body_html
  bodyText: text('body_text'),
  bodyHtml: text('body_html'),
  providerMessageId: text('provider_message_id'),
  emailMessageId: text('email_message_id'),
  inReplyTo: text('in_reply_to'),
  referencesHeader: text('references_header'),
  actorType: text('actor_type'), // operator | agent | system | provider
  actorName: text('actor_name'),
  structuredOutcome: jsonb('structured_outcome'), // AI-classified outcome (interested, not_interested, etc.)
  occurredAt: timestamp('occurred_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('interactions_organization_id_idx').on(table.organizationId),
  missionIdIdx: index('interactions_mission_id_idx').on(table.missionId),
  campaignIdIdx: index('interactions_campaign_id_idx').on(table.campaignId),
  contactIdIdx: index('interactions_contact_id_idx').on(table.contactId),
  channelDirectionIdx: index('interactions_channel_direction_idx').on(table.channel, table.direction),
  occurredAtIdx: index('interactions_occurred_at_idx').on(table.occurredAt),
}));

export const interactionRelations = relations(interactions, ({ one }) => ({
  organization: one(projects, { fields: [interactions.organizationId], references: [projects.id] }),
  mission: one(goals, { fields: [interactions.missionId], references: [goals.id] }),
  campaign: one(campaigns, { fields: [interactions.campaignId], references: [campaigns.id] }),
  contact: one(contacts, { fields: [interactions.contactId], references: [contacts.id] }),
  company: one(companies, { fields: [interactions.companyId], references: [companies.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CRM CONTACT BOOK
// Multiple emails/phones, append-only timeline, unmatched inbound, merges.
// contact_timeline rejects UPDATE and DELETE via crm_reject_timeline_mutation.
// ═══════════════════════════════════════════════════════════════════════════════

export const contactIdentifiers = pgTable('contact_identifiers', {
  id: uuid('id').primaryKey().defaultRandom(),
  contactId: uuid('contact_id').notNull(),
  kind: text('kind').notNull(), // email | phone
  value: text('value').notNull(),
  verified: boolean('verified').notNull().default(false),
  sourceUrl: text('source_url'),
  foundAt: timestamp('found_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  contactIdx: index('contact_identifiers_contact_id_idx').on(table.contactId),
  kindValueIdx: index('contact_identifiers_kind_value_idx').on(table.kind, table.value),
}));

export const contactTimeline = pgTable('contact_timeline', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  contactId: uuid('contact_id'),
  channel: text('channel').notNull(),
  direction: text('direction').notNull(), // inbound | outbound | internal
  actorType: text('actor_type').notNull(), // operator | agent | system | provider
  actorName: text('actor_name').notNull(),
  eventKind: text('event_kind').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  subject: text('subject'),
  bodyText: text('body_text'),
  bodyHtml: text('body_html'),
  provider: text('provider'),
  providerMessageId: text('provider_message_id'),
  emailMessageId: text('email_message_id'),
  inReplyTo: text('in_reply_to'),
  referencesHeader: text('references_header'),
  replyToken: text('reply_token'),
  interactionId: uuid('interaction_id'),
  sendRecordTable: text('send_record_table'),
  sendRecordId: text('send_record_id'),
  attachments: jsonb('attachments').$type<Array<{ filename: string; contentType: string; sizeBytes: number; storageKey: string }>>().notNull().default([]),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  searchVector: tsvector('search_vector'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  contactOccurredIdx: index('contact_timeline_contact_occurred_idx').on(table.contactId, table.occurredAt),
  orgIdx: index('contact_timeline_organization_id_idx').on(table.organizationId),
}));

export const inboundUnmatched = pgTable('inbound_unmatched', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  channel: text('channel').notNull().default('email'),
  fromAddress: text('from_address'),
  toAddresses: jsonb('to_addresses').$type<string[]>().notNull().default([]),
  subject: text('subject'),
  bodyText: text('body_text'),
  bodyHtml: text('body_html'),
  emailMessageId: text('email_message_id'),
  inReplyTo: text('in_reply_to'),
  referencesHeader: text('references_header'),
  providerMessageId: text('provider_message_id'),
  attachments: jsonb('attachments').$type<Array<{ filename: string; contentType: string; sizeBytes: number; storageKey: string }>>().notNull().default([]),
  status: text('status').notNull().default('unmatched'), // unmatched | attached
  attachedContactId: uuid('attached_contact_id'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  statusIdx: index('inbound_unmatched_status_idx').on(table.status, table.receivedAt),
}));

export const contactMerges = pgTable('contact_merges', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  winnerId: uuid('winner_id').notNull(),
  loserId: uuid('loser_id').notNull(),
  actor: text('actor').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  loserUnique: uniqueIndex('contact_merges_loser_unique').on(table.loserId),
  winnerIdx: index('contact_merges_winner_idx').on(table.winnerId),
}));

export const crmLegacyLinks = pgTable('crm_legacy_links', {
  sourceTable: text('source_table').notNull(),
  sourceId: text('source_id').notNull(),
  contactId: uuid('contact_id'),
  timelineId: uuid('timeline_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.sourceTable, table.sourceId] }),
}));

export const crmOauthTokens = pgTable('crm_oauth_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  accountEmail: text('account_email').notNull(),
  encryptedToken: text('encrypted_token').notNull(),
  scope: text('scope').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  providerEmailUnique: uniqueIndex('crm_oauth_tokens_provider_email_unique').on(table.provider, table.accountEmail),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CRM PHASE 1 — follow-up tasks, lead imports, migration markers
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * The follow-up you owe someone. `dueAt` is what the "due today" list reads;
 * `contact.nextFollowUpAt` is kept in step with the earliest open task so the
 * contact list can show it without joining.
 */
export const crmTasks = pgTable('crm_tasks', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  contactId: uuid('contact_id'),
  companyId: uuid('company_id'),
  opportunityId: uuid('opportunity_id'),
  kind: text('kind').notNull().default('follow_up'), // follow_up | call | email | meeting | admin
  title: text('title').notNull(),
  notes: text('notes'),
  dueAt: timestamp('due_at', { withTimezone: true }),
  priority: text('priority').notNull().default('normal'), // low | normal | high
  status: text('status').notNull().default('open'), // open | done | cancelled
  assignedTo: text('assigned_to'),
  createdBy: text('created_by').notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  completedBy: text('completed_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  statusDueIdx: index('crm_tasks_status_due_idx').on(table.organizationId, table.status, table.dueAt),
  contactIdx: index('crm_tasks_contact_idx').on(table.contactId),
}));

/** One reviewed copy of researched leads into the contact book, and its undo. */
export const crmLeadImports = pgTable('crm_lead_imports', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  status: text('status').notNull().default('applied'), // applied | undone
  filter: jsonb('filter').$type<Record<string, unknown>>().notNull().default({}),
  matched: integer('matched').notNull().default(0),
  createdCount: integer('created_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  appliedBy: text('applied_by').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  undoneBy: text('undone_by'),
  undoneAt: timestamp('undone_at', { withTimezone: true }),
  notes: text('notes'),
});

export const crmLeadImportRows = pgTable('crm_lead_import_rows', {
  id: uuid('id').primaryKey().defaultRandom(),
  batchId: uuid('batch_id').notNull(),
  /** researched_leads.id is text; the row type matches it on purpose. */
  leadId: text('lead_id').notNull(),
  contactId: uuid('contact_id'),
  outcome: text('outcome').notNull(), // created | matched | skipped
  detail: text('detail'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  batchIdx: index('crm_lead_import_rows_batch_idx').on(table.batchId),
  batchLeadUnique: uniqueIndex('crm_lead_import_rows_batch_lead_unique').on(table.batchId, table.leadId),
}));

/**
 * Exactly-once markers for CRM migration work. Migration statements re-run on
 * every boot, so anything that must happen once records a marker here.
 */
export const crmMigrationMarkers = pgTable('crm_migration_markers', {
  name: text('name').primaryKey(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One run of a marketing-tool integration: an audience push to Mailchimp,
 * Klaviyo, Active Campaign or HubSpot, a pull, or a webhook we accepted. The
 * credentials themselves live encrypted in provider_connections; this table is
 * the honest history of what was sent, so the settings screen can show "last
 * sync: 42 pushed, 3 skipped" instead of a bare "connected".
 */
export const crmMarketingSyncs = pgTable('crm_marketing_syncs', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  provider: text('provider').notNull(), // mailchimp | klaviyo | activecampaign | hubspot
  connectionId: uuid('connection_id'), // provider_connections.id
  direction: text('direction').notNull().default('push'), // push | pull | webhook
  status: text('status').notNull().default('ok'), // ok | partial | error
  audience: text('audience'),
  pushed: integer('pushed').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  error: text('error'),
  createdBy: text('created_by').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
}, (table) => ({
  orgProviderIdx: index('crm_marketing_syncs_org_provider_idx').on(table.organizationId, table.provider, table.startedAt),
  statusIdx: index('crm_marketing_syncs_status_idx').on(table.status),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CALLS (full call tracking - extends callBridgeSessions pattern)
// ═══════════════════════════════════════════════════════════════════════════════
// Note: callBridgeSessions remains for operator-bridged calls. This table is for
// outbound AI calls from campaigns.

export const calls = pgTable('calls', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  missionId: text('mission_id'), // goals.id
  campaignId: uuid('campaign_id'), // campaigns.id
  contactId: uuid('contact_id'), // contacts.id
  providerConnectionId: uuid('provider_connection_id'), // provider_connections.id
  externalCallId: text('external_call_id'), // Telnyx/Vapi call id
  callControlId: text('call_control_id'), // Telnyx call_control_id
  callSessionId: text('call_session_id'), // voice AI session id
  fromNumber: varchar('from_number', { length: 20 }),
  toNumber: varchar('to_number', { length: 20 }),
  direction: text('direction').notNull(), // inbound | outbound
  status: text('status').notNull().default('requested'), // requested | queued | initiated | ringing | answered | bridged | completed | failed | cancelled
  disposition: text('disposition'), // human | voicemail | no_answer | busy | wrong_number | interested | not_interested | callback | qualified | booked | dnc | failed
  startedAt: timestamp('started_at', { withTimezone: true }),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  durationSeconds: integer('duration_seconds'),
  recordingUri: text('recording_uri'),
  transcriptId: uuid('transcript_id'),
  aiProvider: text('ai_provider'), // deepgram | vapi | other
  costCents: integer('cost_cents'),
  errorCode: text('error_code'),
  errorDetail: jsonb('error_detail'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('calls_organization_id_idx').on(table.organizationId),
  missionIdIdx: index('calls_mission_id_idx').on(table.missionId),
  campaignIdIdx: index('calls_campaign_id_idx').on(table.campaignId),
  contactIdIdx: index('calls_contact_id_idx').on(table.contactId),
  statusIdx: index('calls_status_idx').on(table.status),
  dispositionIdx: index('calls_disposition_idx').on(table.disposition),
  externalCallIdUnique: uniqueIndex('calls_external_call_id_unique').on(table.externalCallId)
    .where(sql`${table.externalCallId} IS NOT NULL`),
}));

export const callRelations = relations(calls, ({ one }) => ({
  organization: one(projects, { fields: [calls.organizationId], references: [projects.id] }),
  mission: one(goals, { fields: [calls.missionId], references: [goals.id] }),
  campaign: one(campaigns, { fields: [calls.campaignId], references: [campaigns.id] }),
  contact: one(contacts, { fields: [calls.contactId], references: [contacts.id] }),
  providerConnection: one(providerConnections, { fields: [calls.providerConnectionId], references: [providerConnections.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// PROVIDER EVENTS (idempotent webhook ingestion - Section 14 of spec)
// ═══════════════════════════════════════════════════════════════════════════════

export const providerEvents = pgTable('provider_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(), // telnyx | resend | google | etc.
  externalEventId: text('external_event_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  status: text('status').notNull().default('received'), // received | processed | ignored | failed
  attemptCount: integer('attempt_count').notNull().default(1),
  lastError: jsonb('last_error'),
}, (table) => ({
  providerEventIdUnique: uniqueIndex('provider_events_provider_event_id_unique')
    .on(table.provider, table.externalEventId),
  statusIdx: index('provider_events_status_idx').on(table.status),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CALENDAR
// ═══════════════════════════════════════════════════════════════════════════════

export const calendarConnections = pgTable('calendar_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  provider: text('provider').notNull(), // google | microsoft
  externalAccountId: text('external_account_id'),
  encryptedCredentials: jsonb('encrypted_credentials').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull().default('connected'), // connected | degraded | disconnected
  configuration: jsonb('configuration').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('calendar_connections_organization_id_idx').on(table.organizationId),
}));

export const meetings = pgTable('meetings', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  missionId: text('mission_id'), // goals.id
  contactId: uuid('contact_id'), // contacts.id
  provider: text('provider'), // google | microsoft | manual
  externalEventId: text('external_event_id'),
  title: varchar('title', { length: 500 }).notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  status: text('status').notNull().default('proposed'), // proposed | scheduled | completed | cancelled | no_show
  meetingUrl: text('meeting_url'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('meetings_organization_id_idx').on(table.organizationId),
  contactIdIdx: index('meetings_contact_id_idx').on(table.contactId),
  statusIdx: index('meetings_status_idx').on(table.status),
}));

export const meetingAttendees = pgTable('meeting_attendees', {
  id: uuid('id').primaryKey().defaultRandom(),
  meetingId: uuid('meeting_id').notNull(), // meetings.id
  contactId: uuid('contact_id').notNull(), // contacts.id
  role: text('role').notNull().default('attendee'), // attendee | organizer
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  meetingIdIdx: index('meeting_attendees_meeting_id_idx').on(table.meetingId),
  meetingContactUnique: uniqueIndex('meeting_attendees_meeting_contact_unique')
    .on(table.meetingId, table.contactId),
}));

// Active holds exclude each other with a btree_gist range constraint.
// See lib/db/drizzle/20261003_calendar_booking.sql. Drizzle's table builder
// does not emit EXCLUDE USING gist, so the SQL migration is authoritative.
export const calendarSlotHolds = pgTable('calendar_slot_holds', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  status: text('status').notNull().default('held'), // held | consumed | released | expired
  holderAgentId: text('holder_agent_id'),
  holderName: text('holder_name'),
  contactId: uuid('contact_id'),
  meetingId: uuid('meeting_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgStatusIdx: index('calendar_slot_holds_org_status_idx').on(table.organizationId, table.status, table.startsAt),
}));

export const calendarBookingSettings = pgTable('calendar_booking_settings', {
  organizationId: text('organization_id').primaryKey(),
  timezone: text('timezone').notNull().default('America/Chicago'),
  workingHours: jsonb('working_hours').$type<Array<{ day: number; start: string; end: string }>>().notNull(),
  bufferBeforeMinutes: integer('buffer_before_minutes').notNull().default(10),
  bufferAfterMinutes: integer('buffer_after_minutes').notNull().default(10),
  noBookBlocks: jsonb('no_book_blocks').$type<Array<{ id: string; start: string; end: string; label?: string }>>().notNull().default([]),
  maxMeetingsPerDay: integer('max_meetings_per_day').notNull().default(8),
  minimumNoticeMinutes: integer('minimum_notice_minutes').notNull().default(60),
  holdMinutes: integer('hold_minutes').notNull().default(10),
  slotMinutes: integer('slot_minutes').notNull().default(30),
  busyCalendarIds: jsonb('busy_calendar_ids').$type<string[]>().notNull().default([]),
  bookingCalendarId: text('booking_calendar_id'),
  agentColors: jsonb('agent_colors').$type<Record<string, { hex: string; googleColorId: string }>>().notNull().default({}),
  operatorDisplayName: text('operator_display_name').notNull().default('Matthew'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const availabilityRules = pgTable('availability_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  contactId: uuid('contact_id'), // contacts.id (nullable for org-level rules)
  rule: jsonb('rule').$type<Record<string, unknown>>().notNull(), // day-of-week, time ranges, etc.
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('availability_rules_organization_id_idx').on(table.organizationId),
  contactIdIdx: index('availability_rules_contact_id_idx').on(table.contactId),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// PIPELINE
// ═══════════════════════════════════════════════════════════════════════════════

export const pipelineStages = pgTable('pipeline_stages', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  name: varchar('name', { length: 100 }).notNull(),
  position: integer('position').notNull(),
  type: text('type'), // lead | opportunity | closing
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('pipeline_stages_organization_id_idx').on(table.organizationId),
  orgPositionUnique: uniqueIndex('pipeline_stages_org_position_unique')
    .on(table.organizationId, table.position),
}));

export const salesOpportunities = pgTable('sales_opportunities', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  contactId: uuid('contact_id'), // contacts.id
  companyId: uuid('company_id'), // companies.id
  missionId: text('mission_id'), // goals.id
  stageId: uuid('stage_id'), // pipeline_stages.id
  name: varchar('name', { length: 500 }).notNull(),
  amountCents: numeric('amount_cents', { precision: 12, scale: 2 }),
  probability: real('probability'), // 0.0 - 1.0, model-generated if from AI
  probabilitySource: text('probability_source'), // model_generated | manual | rule_based
  source: text('source'), // campaign | referral | inbound | outbound | manual
  ownerUserId: text('owner_user_id'), // users.id (if user system exists)
  status: text('status').notNull().default('open'), // open | qualified | proposed | negotiated | won | lost | stalled
  nextActionAt: timestamp('next_action_at', { withTimezone: true }),
  /** When the deal is expected to close. Drives the board's due column. */
  expectedCloseAt: timestamp('expected_close_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  wonReason: text('won_reason'),
  lostReason: text('lost_reason'),
  /** The single next thing that moves this deal. */
  nextStep: text('next_step'),
  notes: text('notes'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('sales_opportunities_organization_id_idx').on(table.organizationId),
  contactIdIdx: index('sales_opportunities_contact_id_idx').on(table.contactId),
  companyIdIdx: index('sales_opportunities_company_id_idx').on(table.companyId),
  stageIdIdx: index('sales_opportunities_stage_id_idx').on(table.stageId),
  missionIdIdx: index('sales_opportunities_mission_id_idx').on(table.missionId),
  statusIdx: index('sales_opportunities_status_idx').on(table.status),
  orgStatusCloseIdx: index('sales_opportunities_org_status_close_idx').on(table.organizationId, table.status, table.expectedCloseAt),
}));

export const salesOpportunityRelations = relations(salesOpportunities, ({ one }) => ({
  organization: one(projects, { fields: [salesOpportunities.organizationId], references: [projects.id] }),
  contact: one(contacts, { fields: [salesOpportunities.contactId], references: [contacts.id] }),
  company: one(companies, { fields: [salesOpportunities.companyId], references: [companies.id] }),
  mission: one(goals, { fields: [salesOpportunities.missionId], references: [goals.id] }),
  stage: one(pipelineStages, { fields: [salesOpportunities.stageId], references: [pipelineStages.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// KNOWLEDGE (RAG - Section 22 of spec)
// ═══════════════════════════════════════════════════════════════════════════════

export const knowledgeSources = pgTable('knowledge_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  type: text('type').notNull(), // document | url | database | api
  name: varchar('name', { length: 200 }).notNull(),
  uri: text('uri'),
  status: text('status').notNull().default('active'), // active | syncing | error | disabled
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('knowledge_sources_organization_id_idx').on(table.organizationId),
  typeIdx: index('knowledge_sources_type_idx').on(table.type),
}));

export const knowledgeDocuments = pgTable('knowledge_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  sourceId: uuid('source_id').notNull(), // knowledge_sources.id
  contentHash: varchar('content_hash', { length: 64 }), // sha256
  title: varchar('title', { length: 500 }),
  text: text('text'), // extracted text content
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  sourceIdIdx: index('knowledge_documents_source_id_idx').on(table.sourceId),
  contentHashIdx: index('knowledge_documents_content_hash_idx').on(table.contentHash),
}));

export const knowledgeChunks = pgTable('knowledge_chunks', {
  id: uuid('id').primaryKey().defaultRandom(),
  documentId: uuid('document_id').notNull(), // knowledge_documents.id
  text: text('text').notNull(),
  embedding: jsonb('embedding').$type<number[]>(), // vector embedding (stored as array)
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  documentIdIdx: index('knowledge_chunks_document_id_idx').on(table.documentId),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// USAGE LEDGER (Section 19 of spec - unified spend tracking)
// ═══════════════════════════════════════════════════════════════════════════════
// Supersedes/supplements llmSpendDaily for non-LLM spend (voice, sms, etc.)

export const usageLedger = pgTable('usage_ledger', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  missionId: text('mission_id'), // goals.id
  taskId: text('task_id'), // tasks.id
  provider: text('provider').notNull(), // openrouter | telnyx | resend | deepgram | vapi
  category: text('category').notNull(), // ai | voice | sms | email | data | enrichment | other
  quantity: numeric('quantity', { precision: 12, scale: 4 }),
  unit: text('unit'), // requests | minutes | messages | rows | etc.
  amountCents: integer('amount_cents').notNull().default(0),
  externalReference: text('external_reference'), // provider's invoice/reference id
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('usage_ledger_organization_id_idx').on(table.organizationId),
  missionIdIdx: index('usage_ledger_mission_id_idx').on(table.missionId),
  providerIdx: index('usage_ledger_provider_idx').on(table.provider),
  categoryIdx: index('usage_ledger_category_idx').on(table.category),
  createdAtIndex: index('usage_ledger_created_at_idx').on(table.createdAt),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// AUDIT EVENTS (Section 38 of spec)
// ═══════════════════════════════════════════════════════════════════════════════

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  actorType: text('actor_type').notNull(), // user | agent | system | provider
  actorId: text('actor_id').notNull(), // id of the actor (agent id, user id, system name)
  action: text('action').notNull(), // campaign.started | call.initiated | contact.suppressed | etc.
  entityType: text('entity_type'), // campaign | contact | call | approval | opportunity
  entityId: text('entity_id'), // id of the entity (uuid or text)
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('audit_events_organization_id_idx').on(table.organizationId),
  actorTypeIdx: index('audit_events_actor_type_idx').on(table.actorType),
  actionIdx: index('audit_events_action_idx').on(table.action),
  entityTypeIdx: index('audit_events_entity_type_idx').on(table.entityType),
  createdAtIdx: index('audit_events_created_at_idx').on(table.createdAt),
  // Non-unique: one entity accumulates many audit rows (DNC flips, merges, sends).
  entityIdx: index('audit_events_entity_idx').on(table.entityType, table.entityId),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// COMPLIANCE & CAPTURE (Section 9 of spec)
// ═══════════════════════════════════════════════════════════════════════════════
// Consent-gated outreach and cross-channel suppression are covered by the
// consent_records + suppressions tables above. This section adds the
// operational safety layer: contact-level outreach gates, suppression
// propagation, and batch consent audit for TCPA/TCPR/GDPR evidence.

// ── Contact outreach gate (per-contact, per-channel allow/deny/no-decision) ─────
// Computed from consent_records on read; persisted for fast routing decisions.
// A contact is "outreach-safe" on a channel only when the gate is 'allowed'.
// 'denied' and 'pending' block outbound on that channel.

export const contactOutreachGates = pgTable('contact_outreach_gates', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  contactId: uuid('contact_id').notNull(), // contacts.id
  channel: text('channel').notNull(), // phone | sms | email
  gate: text('gate').notNull().default('pending'), // allowed | denied | pending
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  nextReviewAt: timestamp('next_review_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgContactChannelUnique: uniqueIndex('contact_outreach_gates_org_contact_channel_unique')
    .on(table.organizationId, table.contactId, table.channel),
  gateIdx: index('contact_outreach_gates_gate_idx').on(table.gate),
}));

export const contactOutreachGateRelations = relations(contactOutreachGates, ({ one }) => ({
  organization: one(projects, { fields: [contactOutreachGates.organizationId], references: [projects.id] }),
  contact: one(contacts, { fields: [contactOutreachGates.contactId], references: [contacts.id] }),
}));

// ── Suppression propagation audit ────────────────────────────────────────────────
// When a contact opts out on one channel, this records the propagation decision
// to other channels (e.g. phone opt-out → suppress sms on same number).

export const suppressionPropagation = pgTable('suppression_propagation', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  sourceSuppressionId: uuid('source_suppression_id').notNull(), // suppressions.id
  targetChannel: text('target_channel').notNull(), // channel being suppressed
  targetIdentifier: text('target_identifier'), // email/phone affected
  action: text('action').notNull(), // suppress | lift | skip
  reason: text('reason'), // derived from source reason
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  sourceIdx: index('suppression_propagation_source_suppression_id_idx').on(table.sourceSuppressionId),
}));

// ── Batch consent audit (TCPA/TCPR evidence) ─────────────────────────────────────
// Immutable records of consent-audit snapshots for regulatory evidence.
// One row per audit run; details in metadata.

export const consentAuditSnapshots = pgTable('consent_audit_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  scope: text('scope').notNull(), // all | campaign | contact_list | manual
  scopeRef: text('scope_ref'), // campaign id or contact list id being audited
  status: text('status').notNull().default('running'), // running | completed | failed
  contactsReviewed: integer('contacts_reviewed').notNull().default(0),
  contactsCompliant: integer('contacts_compliant').notNull().default(0),
  contactsNonCompliant: integer('contacts_non_compliant').notNull().default(0),
  findings: jsonb('findings').$type<Record<string, unknown>>(), // per-channel counts, violations
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgIdIdx: index('consent_audit_snapshots_organization_id_idx').on(table.organizationId),
  scopeIdx: index('consent_audit_snapshots_scope_idx').on(table.scope),
  statusIdx: index('consent_audit_snapshots_status_idx').on(table.status),
}));

export const complianceTypeExports = {
  ContactOutreachGate: typeof contactOutreachGates.$inferSelect,
  NewContactOutreachGate: typeof contactOutreachGates.$inferInsert,
  SuppressionPropagation: typeof suppressionPropagation.$inferSelect,
  NewSuppressionPropagation: typeof suppressionPropagation.$inferInsert,
  ConsentAuditSnapshot: typeof consentAuditSnapshots.$inferSelect,
  NewConsentAuditSnapshot: typeof consentAuditSnapshots.$inferInsert,
};

// ═══════════════════════════════════════════════════════════════════════════════
// MISSION LIFECYCLE STATE (Section 7 of spec)
// ═══════════════════════════════════════════════════════════════════════════════
// Per D1: missions are a new KIND of APEX goal. The spec's mission lifecycle
// statuses are represented via goal.status + task states + the mission_payload
// in goal.result. This section defines the mission payload carrier and the
// computed mission display status. NO dedicated missions table.

// ── Mission payload carrier (lives in goal.result) ───────────────────────────────
// The spec Section 7 mission fields, typed for the goal.result JSON carrier.
// goal.result stores a MissionPayload when the goal is a revenue-ops mission.

export interface MissionPayload {
  objective: string;
  targetDefinition: Record<string, unknown>;
  qualificationRules: Record<string, unknown>;
  allowedChannels: string[];
  policy: Record<string, unknown>;
  budgetCents: number;
  spentCents: number;
  startsAt?: string;
  deadlineAt?: string;
  displayStatus?: MissionDisplayStatus;
}

export type MissionDisplayStatus =
  | 'draft'
  | 'validating'
  | 'ready'
  | 'running'
  | 'waiting_approval'
  | 'paused'
  | 'blocked'
  | 'budget_exhausted'
  | 'completed'
  | 'cancelled'
  | 'failed';

// ── Mission step / task-run (Section 7.4) ─────────────────────────────────────────
// Each mission step is backed by an APEX task with mission_step_id in task.result.
// This table is the metadata layer — the execution is an APEX task.

export const missionSteps = pgTable('mission_steps', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: text('organization_id').notNull(), // projects.id
  missionId: text('mission_id').notNull(), // goals.id
  position: integer('position').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  channel: text('channel'), // call | sms | email | task | webhook
  status: text('status').notNull().default('pending'), // pending | ready | in_progress | done | failed | skipped | blocked
  taskId: text('task_id'), // tasks.id when the step is backed by an APEX task
  outcome: jsonb('outcome').$type<Record<string, unknown>>(), // result of the step execution
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orgMissionIdx: index('mission_steps_organization_id_idx').on(table.organizationId),
  missionIdIdx: index('mission_steps_mission_id_idx').on(table.missionId),
  positionIdx: index('mission_steps_position_idx').on(table.position),
  statusIdx: index('mission_steps_status_idx').on(table.status),
}));

export const missionStepRelations = relations(missionSteps, ({ one }) => ({
  organization: one(projects, { fields: [missionSteps.organizationId], references: [projects.id] }),
  mission: one(goals, { fields: [missionSteps.missionId], references: [goals.id] }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// TYPE EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

export type ProviderConnection = typeof providerConnections.$inferSelect;
export type NewProviderConnection = typeof providerConnections.$inferInsert;
export type Company = typeof companies.$inferSelect;
export type NewCompany = typeof companies.$inferInsert;
export type Contact = typeof contacts.$inferSelect;
export type NewContact = typeof contacts.$inferInsert;
export type AiCallConsent = typeof aiCallConsents.$inferSelect;
export type NewAiCallConsent = typeof aiCallConsents.$inferInsert;
export type ConsentRecord = typeof consentRecords.$inferSelect;
export type NewConsentRecord = typeof consentRecords.$inferInsert;
export type Suppression = typeof suppressions.$inferSelect;
export type NewSuppression = typeof suppressions.$inferInsert;
export type Campaign = typeof campaigns.$inferSelect;
export type NewCampaign = typeof campaigns.$inferInsert;
export type Sequence = typeof sequences.$inferSelect;
export type NewSequence = typeof sequences.$inferInsert;
export type SequenceStep = typeof sequenceSteps.$inferSelect;
export type NewSequenceStep = typeof sequenceSteps.$inferInsert;
export type CampaignEnrollment = typeof campaignEnrollments.$inferSelect;
export type NewCampaignEnrollment = typeof campaignEnrollments.$inferInsert;
export type OutreachStrategy = typeof outreachStrategies.$inferSelect;
export type NewOutreachStrategy = typeof outreachStrategies.$inferInsert;
export type SequenceStepExecution = typeof sequenceStepExecutions.$inferSelect;
export type NewSequenceStepExecution = typeof sequenceStepExecutions.$inferInsert;
export type Interaction = typeof interactions.$inferSelect;
export type NewInteraction = typeof interactions.$inferInsert;
export type ContactIdentifier = typeof contactIdentifiers.$inferSelect;
export type ContactTimelineRow = typeof contactTimeline.$inferSelect;
export type InboundUnmatched = typeof inboundUnmatched.$inferSelect;
export type ContactMerge = typeof contactMerges.$inferSelect;
export type Call = typeof calls.$inferSelect;
export type NewCall = typeof calls.$inferInsert;
export type ProviderEvent = typeof providerEvents.$inferSelect;
export type NewProviderEvent = typeof providerEvents.$inferInsert;
export type CalendarConnection = typeof calendarConnections.$inferSelect;
export type NewCalendarConnection = typeof calendarConnections.$inferInsert;
export type Meeting = typeof meetings.$inferSelect;
export type NewMeeting = typeof meetings.$inferInsert;
export type MeetingAttendee = typeof meetingAttendees.$inferSelect;
export type NewMeetingAttendee = typeof meetingAttendees.$inferInsert;
export type CalendarSlotHold = typeof calendarSlotHolds.$inferSelect;
export type NewCalendarSlotHold = typeof calendarSlotHolds.$inferInsert;
export type CalendarBookingSetting = typeof calendarBookingSettings.$inferSelect;
export type NewCalendarBookingSetting = typeof calendarBookingSettings.$inferInsert;
export type AvailabilityRule = typeof availabilityRules.$inferSelect;
export type NewAvailabilityRule = typeof availabilityRules.$inferInsert;
export type PipelineStage = typeof pipelineStages.$inferSelect;
export type NewPipelineStage = typeof pipelineStages.$inferInsert;
export type KnowledgeSource = typeof knowledgeSources.$inferSelect;
export type NewKnowledgeSource = typeof knowledgeSources.$inferInsert;
export type KnowledgeDocument = typeof knowledgeDocuments.$inferSelect;
export type NewKnowledgeDocument = typeof knowledgeDocuments.$inferInsert;
export type KnowledgeChunk = typeof knowledgeChunks.$inferSelect;
export type NewKnowledgeChunk = typeof knowledgeChunks.$inferInsert;
export type UsageLedgerEntry = typeof usageLedger.$inferSelect;
export type NewUsageLedgerEntry = typeof usageLedger.$inferInsert;
export type AuditEvent = typeof auditEvents.$inferSelect;
export type NewAuditEvent = typeof auditEvents.$inferInsert;
export type ContactOutreachGate = typeof contactOutreachGates.$inferSelect;
export type NewContactOutreachGate = typeof contactOutreachGates.$inferInsert;
export type SuppressionPropagation = typeof suppressionPropagation.$inferSelect;
export type NewSuppressionPropagation = typeof suppressionPropagation.$inferInsert;
export type ConsentAuditSnapshot = typeof consentAuditSnapshots.$inferSelect;
export type NewConsentAuditSnapshot = typeof consentAuditSnapshots.$inferInsert;
export type MissionStep = typeof missionSteps.$inferSelect;
export type NewMissionStep = typeof missionSteps.$inferInsert;
