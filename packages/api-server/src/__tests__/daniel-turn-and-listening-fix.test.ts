import { describe, expect, it, vi } from 'vitest';
import { classifyTurnCompleteness, shouldBargeInDaniel } from '../outbound-call-campaign-brain.js';
import { handleDeepgramMessage, setStreamTranscriptHandlers } from '../outbound-call-campaign-stream.js';
import { filterLiveCoachNotes, mergeQaLessons, qaReviewIntervalMs, sanitizeQaLesson } from '../outbound-call-campaign-qa-rules.js';
import { conversationFacts, enforceProfessionalReply } from '@workspace/core';

describe('Daniel listening, turn-taking and booking guards', () => {
  it('treats "I said" as incomplete so Daniel does not answer mid-thought', () => {
    expect(classifyTurnCompleteness('I said')).toBe('incomplete');
  });

  it('does not barge in on short partials or low-confidence noise, but does on real words', () => {
    expect(shouldBargeInDaniel('Yes', false)).toBe(false);
    expect(shouldBargeInDaniel('I said', false)).toBe(false);
    expect(shouldBargeInDaniel('Marcus handles the website', false)).toBe(true);
    expect(shouldBargeInDaniel('Marcus', true)).toBe(true);
    expect(shouldBargeInDaniel('yes okay fine', false, 0.2)).toBe(false);
  });

  it('flushes buffered speech even when SpeechStarted clears the earlier flush timer', async () => {
    vi.useFakeTimers();
    try {
      const finals: string[] = [];
      setStreamTranscriptHandlers({ onPartial: () => {}, onFinal: (_id, text) => { finals.push(text); }, onSpeechStarted: () => {} });
      const s: any = { callControlId: 'test-call', segments: [], interim: '', speechActive: false, flushTimer: null, lastVoiceAtMs: 0 };
      handleDeepgramMessage(s, { type: 'Results', is_final: true, speech_final: false, channel: { alternatives: [{ transcript: 'Marcus handles it' }] } });
      handleDeepgramMessage(s, { type: 'SpeechStarted' });
      handleDeepgramMessage(s, { type: 'Results', is_final: false, speech_final: false, channel: { alternatives: [{ transcript: 'right now' }] } });
      await vi.advanceTimersByTimeAsync(600);
      expect(finals).toHaveLength(1);
      expect(finals[0]).toContain('Marcus handles it');
    } finally {
      vi.useRealTimers();
    }
  });

  it('captures lowercase handler names instead of pivoting back to the pitch question', () => {
    const t = "Agent: Hey, my name is Daniel.\nAgent: Who is responsible for your website?";
    const ctx = { transcript: t + '\nThem: marcus handles it', lastUtterance: 'marcus handles it', websiteProblem: 'site down' };
    expect(conversationFacts(ctx).contactName).toBe('Marcus');
    expect(enforceProfessionalReply('Would you be open to seeing what that would look like?', ctx)).toContain('Marcus');
    expect(conversationFacts({ transcript: t + '\nThem: Alright.', lastUtterance: 'Alright.' }).contactName).toBeNull();
  });

  it('blocks confirming an un-agreed clock time and drops unsupported live-coach claims', () => {
    const t = "Agent: Hey, my name is Daniel.\nAgent: Who is responsible for your website?\nAgent: Would you be open to seeing what that would look like?\nThem: Yes";
    const reply = enforceProfessionalReply('Perfect, let’s lock in today at 12:00 PM Central. Could you confirm the best number and email?', {
      transcript: t, lastUtterance: 'I said', websiteProblem: 'site down',
    });
    expect(reply).not.toContain('12:00 PM');
    const bogus = [
      'Stop asking who handles the website; they already said “Hello?” and “Alright.”',
      "They said 'Yes' to seeing a walkthrough—move to scheduling.",
    ];
    expect(filterLiveCoachNotes(bogus, t + '\nThem: Hello?\nThem: Alright.')).toEqual([]);
  });
}
  it('runs post-call QA immediately by default, supports 5-minute backoff, and purges pushy lessons', () => {
    expect(qaReviewIntervalMs({})).toBe(0);
    expect(qaReviewIntervalMs({ OUTBOUND_DANIEL_QA_INTERVAL_MS: '300000' })).toBe(300000);
    expect(sanitizeQaLesson("If they say the person isn't available, ask who handles the website in the same breath.")).toBeNull();
    const good = 'Acknowledge what the caller answered before asking the next question.';
    const merged = mergeQaLessons([{ lesson: "Ask who handles the website in the same breath.", count: 5 }], [good]);
    expect(merged.some((x) => /same breath/.test(x.lesson))).toBe(false);
    expect(merged.some((x) => x.lesson === good)).toBe(true);
  });
});
