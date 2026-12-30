import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimOperator,
  detectTransferIntent,
  hasTransferToken,
  noteOperatorJoined,
  noteOperatorRinging,
  operatorBusyElsewhere,
  releaseOperator,
  resetOperatorPresenceForTests,
  stripTransferToken,
  transferEnabled,
} from '../outbound-call-campaign-transfer.js';
import { buildBrainMessages, cleanSpokenReply, type BrainInput } from '../outbound-call-campaign-brain.js';

const pitch = [
  "Agent: Hi, this is Daniel with Don Matthews Design. Who handles y'all's website?",
  'Them: I do.',
  'Agent: Would you be interested in getting it fixed up for 2027?',
].join('\n');

describe('transfer intent', () => {
  it('transfers when the decision maker says yes to getting the site fixed', () => {
    const r = detectTransferIntent({ utterance: 'Yeah, sure.', transcript: `${pitch}\nThem: Yeah, sure.`, stage: 'decision_maker' });
    expect(r.transfer).toBe(true);
    expect(r.reason).toBe('yes_to_fix');
  });

  it("transfers on sign me up / let's do it", () => {
    expect(detectTransferIntent({ utterance: 'Sign me up.', transcript: pitch, stage: 'interested' }).transfer).toBe(true);
    expect(detectTransferIntent({ utterance: "Let's do it.", transcript: pitch, stage: 'decision_maker' }).transfer).toBe(true);
  });

  it('transfers when they ask for Don or a person', () => {
    expect(detectTransferIntent({ utterance: 'Can I talk to Don?', transcript: pitch, stage: 'decision_maker' }).reason).toBe('asked_for_person');
    expect(detectTransferIntent({ utterance: 'Can I speak to a real person?', transcript: pitch, stage: 'decision_maker' }).transfer).toBe(true);
  });

  it('transfers on a pricing question only after interest', () => {
    const cold = 'Agent: Hi, this is Daniel.\nThem: How much does it cost?';
    expect(detectTransferIntent({ utterance: 'How much does it cost?', transcript: cold, stage: 'opening' }).transfer).toBe(false);
    const warm = `${pitch}\nThem: Yeah, maybe.\nAgent: Anyone who signs up today gets three free months.\nThem: How much is it?`;
    expect(detectTransferIntent({ utterance: 'How much is it?', transcript: warm, stage: 'decision_maker' }).reason).toBe('pricing_after_interest');
  });

  it('uses the brain [TRANSFER] signal only past the opener', () => {
    expect(detectTransferIntent({ utterance: 'That could work for us.', transcript: pitch, stage: 'decision_maker', brainTransfer: true }).reason).toBe('brain_signal');
    expect(detectTransferIntent({ utterance: 'That could work for us.', transcript: 'Agent: Hi.\nThem: That could work for us.', stage: 'opening', brainTransfer: true }).transfer).toBe(false);
  });

  it('never transfers on voicemail, IVR, negatives, gatekeepers, or test calls', () => {
    expect(detectTransferIntent({ utterance: 'Please leave a message after the tone. Sign me up.', transcript: pitch, stage: 'decision_maker' }).transfer).toBe(false);
    expect(detectTransferIntent({ utterance: 'Sign me up', transcript: pitch, stage: 'voicemail' }).transfer).toBe(false);
    expect(detectTransferIntent({ utterance: 'Sign me up', transcript: pitch, stage: 'decision_maker', voicemail: true }).transfer).toBe(false);
    expect(detectTransferIntent({ utterance: 'No, not interested.', transcript: pitch, stage: 'decision_maker', brainTransfer: true }).transfer).toBe(false);
    expect(detectTransferIntent({ utterance: "He's not in, can I talk to someone?", transcript: pitch, stage: 'gatekeeper' }).transfer).toBe(false);
    expect(detectTransferIntent({ utterance: 'Sign me up', transcript: pitch, stage: 'decision_maker', testCall: true }).transfer).toBe(false);
    expect(detectTransferIntent({ utterance: 'Yeah sure', transcript: `${pitch}\nThem: Yeah sure`, stage: 'decision_maker', scriptedLocked: true }).transfer).toBe(false);
  });

  it('does not treat a bare yes to the owner question as interest', () => {
    const owner = 'Agent: Am I speaking with the owner?\nThem: Yes.';
    expect(detectTransferIntent({ utterance: 'Yes.', transcript: owner, stage: 'decision_maker' }).transfer).toBe(false);
  });
});

describe('transfer token', () => {
  it('detects and strips the token, and the spoken cleaner drops it anyway', () => {
    expect(hasTransferToken('Great, one moment. [TRANSFER]')).toBe(true);
    expect(stripTransferToken('Great, one moment. [TRANSFER]')).toBe('Great, one moment.');
    expect(cleanSpokenReply('Great, let me grab Don. [TRANSFER]', 3)).not.toMatch(/transfer/i);
  });
});

describe('transfer prompt', () => {
  afterEach(() => vi.unstubAllEnvs());
  const input: BrainInput = {
    transcript: 'Agent: Hey, this is Daniel.',
    lastUtterance: 'Can I talk to Don?',
    lead: { businessName: 'Lone Star Plumbing' },
    scriptedReply: 'Let us book a time.',
  };

  it('books appointments by default and only asks for transfers when opted in', () => {
    vi.stubEnv('OUTBOUND_DANIEL_TRANSFER', undefined);
    for (const value of [undefined, '', 'off']) {
      vi.stubEnv('OUTBOUND_DANIEL_TRANSFER', value);
      const sys = buildBrainMessages(input)[0]!.content;
      expect(sys).toContain('do NOT transfer');
      expect(sys).toContain('lock in an appointment with Don yourself');
      expect(sys).not.toContain('[TRANSFER]');
    }
    vi.stubEnv('OUTBOUND_DANIEL_TRANSFER', 'on');
    expect(buildBrainMessages(input)[0]!.content).toContain('[TRANSFER]');
    const inbound = buildBrainMessages({ ...input, isInbound: true })[0]!.content;
    expect(inbound).toContain('do NOT transfer');
    expect(inbound).not.toContain('[TRANSFER]');
  });
});

describe('kill switch and operator occupancy', () => {
  afterEach(() => resetOperatorPresenceForTests());

  it('is off by default and on only when OUTBOUND_DANIEL_TRANSFER explicitly enables it', () => {
    expect(transferEnabled({})).toBe(false);
    expect(transferEnabled({ OUTBOUND_DANIEL_TRANSFER: '' })).toBe(false);
    expect(transferEnabled({ OUTBOUND_DANIEL_TRANSFER: 'off' })).toBe(false);
    expect(transferEnabled({ OUTBOUND_DANIEL_TRANSFER: 'OFF' })).toBe(false);
    expect(transferEnabled({ OUTBOUND_DANIEL_TRANSFER: 'unexpected' })).toBe(false);
    for (const value of ['on', ' ON ', 'true', '1']) {
      expect(transferEnabled({ OUTBOUND_DANIEL_TRANSFER: value })).toBe(true);
    }
  });

  it('lets only one live call hold Matthew at a time', () => {
    expect(claimOperator('a')).toBe(true);
    expect(claimOperator('b')).toBe(false);
    noteOperatorRinging('a');
    expect(operatorBusyElsewhere('b')).toBe(true);
    noteOperatorJoined('a');
    expect(claimOperator('b')).toBe(false);
    releaseOperator('a');
    expect(claimOperator('b')).toBe(true);
  });
});
