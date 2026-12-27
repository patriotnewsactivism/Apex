/** A signed agreement for tests. Made-up people and numbers only. */
import {
  currentAiCallDisclosure,
  type AiCallConsentForm,
  type AiCallConsentRecord,
} from '../packages/core/src/ai-call-consent.ts';

const DAY = 24 * 60 * 60 * 1000;

/** A zone where it is around noon at `at`, so calling hours never depend on when a test runs. */
export function noonZone(at: Date): string {
  const offset = 12 - at.getUTCHours(); // local = UTC + offset, -11..12
  // Etc/GMT zones are named with the sign reversed.
  return offset === 0 ? 'Etc/GMT' : offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
}

export function signedAgreement(phoneE164: string, at: Date, change: Partial<AiCallConsentRecord> = {}): AiCallConsentRecord {
  const wording = currentAiCallDisclosure();
  return {
    id: `agreement-${phoneE164}`,
    phoneE164,
    signature: 'Pat Example',
    timezone: noonZone(at),
    sellerName: wording.sellerName,
    disclosureVersion: wording.version,
    disclosureText: wording.text,
    disclosureSha256: wording.sha256,
    grantedAt: new Date(at.getTime() - DAY),
    expiresAt: new Date(at.getTime() + 30 * DAY),
    revokedAt: null,
    ...change,
  };
}

export function signedForm(phoneE164: string, at: Date, change: Partial<AiCallConsentForm> = {}): AiCallConsentForm {
  return {
    fullName: 'Pat Example',
    signature: 'Pat Example',
    businessName: 'Example Plumbing',
    email: `pat-${phoneE164.slice(2)}@example.com`,
    phoneE164,
    timezone: noonZone(at),
    emailOptIn: false,
    source: 'web',
    campaign: null,
    ...change,
  };
}
