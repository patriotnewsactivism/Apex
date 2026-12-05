import { describe, expect, it } from 'vitest';
import {
  attendanceDisplay,
  groundedFallbackAnswer,
  KNOWLEDGE_DEFER_ANSWER,
  nextQualifyingQuestion,
  nextSlideIndex,
  normalizeWebinarCatalog,
  recommendSlide,
  retrieveKnowledge,
  scoreQualifyingAnswers,
  transitionPresenter,
} from '@workspace/core';

describe('webinar catalog normalization', () => {
  it('creates a second webinar as pure data with unique slide ids', () => {
    const entry = normalizeWebinarCatalog({
      title: 'BuildMyBot Only',
      topic: 'Customer conversations',
      hostAvatar: 'Marcus',
      mode: 'cohost',
      slides: [
        { id: 'intro', title: 'Intro', kicker: '', durationSeconds: 60, bullets: [], narration: 'Hi' },
        { id: 'intro', title: 'Intro again', kicker: '', durationSeconds: 60, bullets: [], narration: 'Hi' },
      ],
      knowledgeDocs: [{ id: 'faq', title: 'FAQ', body: 'BuildMyBot answers calls.' }],
      qualifyingQuestions: [{ id: 'pain', prompt: 'Biggest pain?', kind: 'choice', choices: ['Missed calls'], intentValues: ['missed calls'], tag: 'calls' }],
    });
    expect(entry.slug).toBe('buildmybot-only');
    expect(entry.mode).toBe('cohost');
    expect(entry.slides.map((s) => s.id)).toEqual(['intro', 'intro-2']);
    expect(entry.knowledgeDocs).toHaveLength(1);
    expect(entry.qualifyingQuestions[0]?.tag).toBe('calls');
  });

  it('rejects a missing title', () => {
    expect(() => normalizeWebinarCatalog({ title: 'x' })).toThrow();
  });
});

describe('honest attendance display', () => {
  it('hides the numeric count when low, never inflates', () => {
    expect(attendanceDisplay(1)).toEqual({ label: 'Live now', showCount: false, count: null });
    expect(attendanceDisplay(9).count).toBeNull();
    expect(attendanceDisplay(10)).toEqual({ label: '10 live', showCount: true, count: 10 });
    expect(attendanceDisplay(42).label).toBe('42 live');
  });
});

describe('co-host presenter state machine', () => {
  it('hands off host -> avatar -> host and autonomous', () => {
    expect(transitionPresenter('host_led', 'handoff_to_avatar')).toBe('avatar_led');
    expect(transitionPresenter('avatar_led', 'take_back')).toBe('host_led');
    expect(transitionPresenter('host_led', 'start_autonomous')).toBe('autonomous');
    expect(transitionPresenter('autonomous', 'take_back')).toBe('host_led');
    expect(transitionPresenter('avatar_led', 'end')).toBe('ended');
  });
  it('rejects invalid transitions and ended is terminal', () => {
    expect(() => transitionPresenter('host_led', 'take_back')).toThrow();
    expect(() => transitionPresenter('ended', 'handoff_to_avatar')).toThrow();
  });
});

describe('slides and recommendation', () => {
  it('advances and clamps', () => {
    expect(nextSlideIndex(0, 3, 'next')).toBe(1);
    expect(nextSlideIndex(2, 3, 'next')).toBe(2);
    expect(nextSlideIndex(0, 3, 'previous')).toBe(0);
    expect(nextSlideIndex(0, 3, 99)).toBe(2);
  });
  it('recommends a slide matching qualifying interest', () => {
    const slides = [
      { id: 'a', title: 'A', kicker: '', durationSeconds: 60, bullets: [], narration: '' },
      { id: 'calls', title: 'Calls', kicker: '', durationSeconds: 60, bullets: [], narration: '', tags: ['calls'] },
    ];
    const questions = [{ id: 'pain', prompt: 'Pain?', kind: 'text' as const, tag: 'calls' }];
    expect(recommendSlide(slides, { pain: 'missed calls' }, questions, 0)?.index).toBe(1);
    expect(recommendSlide(slides, {}, questions, 0)).toBeNull();
  });
});

describe('knowledge grounding', () => {
  const docs = [
    { id: 'pricing', title: 'Pricing brief', body: 'Pricing is confirmed by Matthew per scope.' },
    { id: 'voice', title: 'Voice brief', body: 'Voice handling supports barge-in interruption.' },
  ];
  it('retrieves relevant docs and grounds the fallback', () => {
    const hits = retrieveKnowledge(docs, 'How does voice barge-in work?');
    expect(hits[0]?.doc.id).toBe('voice');
    expect(groundedFallbackAnswer(hits)).toContain('Voice brief');
  });
  it('defers instead of guessing when nothing matches', () => {
    const hits = retrieveKnowledge(docs, 'What is the weather on Mars?');
    expect(hits).toHaveLength(0);
    expect(groundedFallbackAnswer(hits)).toBe(KNOWLEDGE_DEFER_ANSWER);
  });
});

describe('qualifying flow', () => {
  const questions = [
    { id: 'pain', prompt: 'Pain?', kind: 'choice' as const, choices: ['Missed calls', 'Other'], intentValues: ['missed calls'] },
    { id: 'timeline', prompt: 'When?', kind: 'text' as const, intentValues: ['now', 'this month'] },
  ];
  it('walks questions in order and scores intent', () => {
    expect(nextQualifyingQuestion(questions, {})?.id).toBe('pain');
    expect(nextQualifyingQuestion(questions, { pain: 'Missed calls' })?.id).toBe('timeline');
    expect(nextQualifyingQuestion(questions, { pain: 'x', timeline: 'now' })).toBeNull();
    expect(scoreQualifyingAnswers(questions, { pain: 'Missed calls', timeline: 'now' }))
      .toEqual({ answered: 2, intentSignals: 2, complete: true });
  });
});
