/**
 * Atlas CRM import seam (APEX overhaul Phase 2).
 *
 * Atlas CRM (crm.apexwork.org) is a separate system with no code link to
 * Apex, and merge/embed/retire is still Matthew's decision. This module is
 * the seam that decision will land on: it normalizes an Atlas export
 * (rows of loose fields, CSV-parsed or JSON) into Apex contact/company
 * candidates and produces a dry-run plan. It writes nothing. When Matthew
 * decides, the apply step reuses graduate.ts matching (email/phone/domain/
 * company key) so an Atlas record that already exists in Apex matches
 * instead of duplicating.
 *
 * Pure and deterministic: field aliases are explicit, unknown columns are
 * reported, never guessed into the wrong field.
 */
import { companyKey, domainKey } from './unified-pipeline.js';
import { extractEmailAddress, normalizePhone } from './pure.js';

export interface AtlasCandidate {
  /** Row index in the export, 0-based, so the plan can point back at it. */
  row: number;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  email: string | null;
  phoneE164: string | null;
  companyName: string | null;
  companyKey: string | null;
  domain: string | null;
  website: string | null;
  city: string | null;
  state: string | null;
  /** Why this row cannot become a contact, when it cannot. */
  skipReason: string | null;
}

export interface AtlasImportPlan {
  dryRun: true;
  considered: number;
  /** Rows that normalize into a contact candidate. */
  candidates: AtlasCandidate[];
  /** Distinct companies across candidates, by identity key. */
  companies: Array<{ key: string; name: string; domain: string | null; contacts: number }>;
  skipped: number;
  /** Export columns we did not recognize, so nothing is silently dropped. */
  unknownColumns: string[];
}

const FIELD_ALIASES: Record<string, string[]> = {
  name: ['name', 'full_name', 'fullname', 'contact_name', 'contact'],
  firstName: ['first_name', 'firstname', 'first'],
  lastName: ['last_name', 'lastname', 'last', 'surname'],
  title: ['title', 'job_title', 'role', 'position'],
  email: ['email', 'email_address', 'work_email'],
  phone: ['phone', 'phone_number', 'mobile', 'cell', 'telephone'],
  company: ['company', 'company_name', 'organization', 'organisation', 'business', 'account'],
  website: ['website', 'url', 'web', 'site', 'domain'],
  city: ['city', 'town'],
  state: ['state', 'region', 'province'],
};

function normalizeHeader(header: string): string {
  return header.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function clean(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalize Atlas export rows into candidates + a dry-run plan.
 * A row needs a person or a company and at least one reachable channel
 * (email or phone) or a company to attach to; anything else is skipped
 * with the reason stated.
 */
export function planAtlasImport(rows: Array<Record<string, unknown>>): AtlasImportPlan {
  const aliasToField = new Map<string, string>();
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    for (const alias of aliases) aliasToField.set(alias, field);
  }

  const unknown = new Set<string>();
  const candidates: AtlasCandidate[] = [];
  let skipped = 0;

  rows.forEach((rawRow, index) => {
    const fields: Record<string, string | null> = {};
    for (const [header, value] of Object.entries(rawRow)) {
      const field = aliasToField.get(normalizeHeader(header));
      if (!field) {
        unknown.add(header);
        continue;
      }
      if (fields[field] == null) fields[field] = clean(value);
    }

    let firstName = fields.firstName ?? null;
    let lastName = fields.lastName ?? null;
    if (!firstName && fields.name) {
      const parts = fields.name.split(/\s+/).filter(Boolean);
      firstName = parts[0] ?? null;
      lastName = parts.length > 1 ? parts.slice(1).join(' ') : lastName;
    }
    const email = extractEmailAddress(fields.email);
    const phoneE164 = normalizePhone(fields.phone);
    const companyName = fields.company ?? null;
    const website = fields.website ?? null;
    const domain = domainKey(website) ?? (email ? domainKey(email.split('@')[1]) : null);

    let skipReason: string | null = null;
    if (!firstName && !companyName) skipReason = 'no person or company name';
    else if (!email && !phoneE164 && !companyName) skipReason = 'no email, phone, or company to attach to';

    if (skipReason) skipped += 1;
    candidates.push({
      row: index,
      firstName,
      lastName,
      title: fields.title ?? null,
      email,
      phoneE164,
      companyName,
      companyKey: companyKey(companyName),
      domain,
      website,
      city: fields.city ?? null,
      state: fields.state ?? null,
      skipReason,
    });
  });

  const companyMap = new Map<string, { key: string; name: string; domain: string | null; contacts: number }>();
  for (const candidate of candidates) {
    if (candidate.skipReason || !candidate.companyName) continue;
    const key = candidate.domain ?? candidate.companyKey;
    if (!key) continue;
    const existing = companyMap.get(key);
    if (existing) existing.contacts += 1;
    else companyMap.set(key, { key, name: candidate.companyName, domain: candidate.domain, contacts: 1 });
  }

  return {
    dryRun: true,
    considered: rows.length,
    candidates,
    companies: [...companyMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skipped,
    unknownColumns: [...unknown].sort(),
  };
}
