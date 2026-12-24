import { describe, expect, it } from 'vitest';
import { pilotPaymentLinkBase, pilotPaymentLinkFor } from '../pilot-payment-link.js';

const BASE = 'https://buy.stripe.com/test_00example';

describe('pilotPaymentLinkBase', () => {
  it('is off when the setting is unset or blank', () => {
    expect(pilotPaymentLinkBase({})).toBeNull();
    expect(pilotPaymentLinkBase({ APEX_PILOT_PAYMENT_LINK: '   ' })).toBeNull();
  });

  it('accepts an https link', () => {
    expect(pilotPaymentLinkBase({ APEX_PILOT_PAYMENT_LINK: ` ${BASE} ` })).toBe(BASE);
  });

  it('refuses anything that is not a plain https URL', () => {
    expect(pilotPaymentLinkBase({ APEX_PILOT_PAYMENT_LINK: 'http://buy.stripe.com/x' })).toBeNull();
    expect(pilotPaymentLinkBase({ APEX_PILOT_PAYMENT_LINK: 'javascript:alert(1)' })).toBeNull();
    expect(pilotPaymentLinkBase({ APEX_PILOT_PAYMENT_LINK: 'not a url' })).toBeNull();
    expect(pilotPaymentLinkBase({ APEX_PILOT_PAYMENT_LINK: 'https://user:pass@buy.stripe.com/x' })).toBeNull();
  });
});

describe('pilotPaymentLinkFor', () => {
  it('prefills the email and sets the application id as the Stripe reference', () => {
    const link = new URL(pilotPaymentLinkFor(BASE, { id: '0b6f1c2e-6a1d-4f7e-9c3a-2f1d7e8a9b10', email: 'Owner+pilot@example.com' }));
    expect(link.origin + link.pathname).toBe(BASE);
    expect(link.searchParams.get('prefilled_email')).toBe('Owner+pilot@example.com');
    expect(link.searchParams.get('client_reference_id')).toBe('0b6f1c2e-6a1d-4f7e-9c3a-2f1d7e8a9b10');
  });

  it('keeps query parameters already on the link', () => {
    const link = new URL(pilotPaymentLinkFor(`${BASE}?locale=en`, { id: 'abc', email: 'a@b.co' }));
    expect(link.searchParams.get('locale')).toBe('en');
  });

  it('drops a malformed email and strips characters Stripe refuses from the reference', () => {
    const link = new URL(pilotPaymentLinkFor(BASE, { id: 'a b/c?d', email: 'nope' }));
    expect(link.searchParams.has('prefilled_email')).toBe(false);
    expect(link.searchParams.get('client_reference_id')).toBe('abcd');
  });
});
