import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, MouseEvent } from 'react';
import {
  ArrowRight,
  CalendarCheck,
  Check,
  LockKeyhole,
  Mail,
  Search,
  Send,
  ShieldCheck,
} from 'lucide-react';
import './PublicLanding.css';

/**
 * apexwork.org public landing.
 * Pilot terms ($1,750 one time, credited toward the first full month) and the
 * plan prices were confirmed by the operator on 2026-12-23, including Growth
 * at up to 5,000 researched prospects a month. Change them only with a new
 * operator decision.
 * No measured performance is shown: there is no sourced metric with a
 * time window and definition to publish here, so evidence is a labeled
 * anonymized sample only.
 */

interface PublicLandingProps {
  onOperatorLogin: () => void;
}

const WORKFLOW_STEPS = [
  {
    id: 'research',
    label: 'Research',
    title: 'Account brief',
    body: 'Apex researches the target account and writes a short brief: why it fits, who decides, and what angle to lead with.',
    detail:
      'Sample brief (anonymized): regional services firm, owner-led, hiring for growth. Decision maker identified by role. Fit reason: high-value jobs, after-hours inquiries, no dedicated follow-up staff.',
  },
  {
    id: 'approve',
    label: 'Approve',
    title: 'You approve what is sent',
    body: 'Nothing goes out on its own. You see the exact message, the channel, and who can approve it before anything is sent.',
    detail:
      'Approval shows the full draft, recipient role, channel, and send window. Approvers are the people you name; Apex cannot widen that list.',
  },
  {
    id: 'follow-up',
    label: 'Follow up',
    title: 'Reply and next action',
    body: 'When a prospect replies, Apex drafts the next step and keeps the full thread attached to the account.',
    detail:
      'Sample reply (fictional): "Send me the short version." Next action drafted for approval: a two-line summary plus two meeting times.',
  },
  {
    id: 'booked',
    label: 'Booked',
    title: 'Appointment and sales handoff',
    body: 'A qualified meeting lands on your calendar with the brief, thread, and qualification notes attached for your team.',
    detail:
      'Handoff packet: account brief, approved messages, reply thread, qualification criteria met, and the booked time. Your team takes the meeting.',
  },
] as const;

const PLANS = [
  {
    name: 'Growth',
    price: '$4,500',
    per: 'per month',
    blurb: 'Ongoing managed pipeline for one market.',
    features: ['Up to 5,000 researched prospects a month', 'Account research and qualification', 'Approved outreach and follow-up', 'Meeting handoff and reporting'],
  },
  {
    name: 'Scale',
    price: '$7,500',
    per: 'per month',
    blurb: 'More markets and campaigns at once.',
    features: ['Everything in Growth', 'Multiple markets or campaigns', 'Priority optimization and support'],
  },
  {
    name: 'Enterprise',
    price: '$12,500+',
    per: 'per month',
    blurb: 'Custom volume, integrations, and governance.',
    features: ['Everything in Scale', 'Custom limits and integrations', 'Dedicated deployment design'],
  },
] as const;

interface PilotForm {
  sell: string;
  reach: string;
  qualified: string;
  email: string;
}

/** Sections a shared link (apexwork.org/#pilot) may open at. */
const SECTION_IDS = ['workflow', 'pilot', 'plans'];

const EMPTY_FORM: PilotForm = { sell: '', reach: '', qualified: '', email: '' };

function validatePilot(form: PilotForm): Partial<Record<keyof PilotForm, string>> {
  const errors: Partial<Record<keyof PilotForm, string>> = {};
  if (form.sell.trim().length < 3) errors.sell = 'Tell us what you sell.';
  if (form.reach.trim().length < 3) errors.reach = 'Tell us whom you want to reach.';
  if (form.qualified.trim().length < 3)
    errors.qualified = 'Tell us what makes a meeting qualified for your team.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim()))
    errors.email = 'Enter a work email so we can reply.';
  return errors;
}

export function PublicLanding({ onOperatorLogin }: PublicLandingProps) {
  const [stepIndex, setStepIndex] = useState(0);
  const [form, setForm] = useState<PilotForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<Partial<Record<keyof PilotForm, string>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const step = WORKFLOW_STEPS[stepIndex];

  const scrollTo = (id: string) =>
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  // Workflow, Pilot and Plans are real links (apexwork.org/#pilot) so they can
  // be shared. A click scrolls smoothly and puts the section in the address
  // bar; opening a shared link scrolls to its section once the page is drawn.
  const goToSection = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    scrollTo(id);
    window.history.replaceState(null, '', `#${id}`);
  };

  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!SECTION_IDS.includes(id)) return;
    const timer = window.setTimeout(() => scrollTo(id), 50);
    return () => window.clearTimeout(timer);
  }, []);

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % WORKFLOW_STEPS.length;
    if (event.key === 'ArrowLeft')
      next = (index - 1 + WORKFLOW_STEPS.length) % WORKFLOW_STEPS.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = WORKFLOW_STEPS.length - 1;
    if (next === null) return;
    event.preventDefault();
    setStepIndex(next);
    tabRefs.current[next]?.focus();
  };

  const submitPilot = async (event: FormEvent) => {
    event.preventDefault();
    const nextErrors = validatePilot(form);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setSubmitting(true);
    // Server intake records the application for guided onboarding / sales
    // handoff (POST /api/pilot/apply; sends no email or invite). If the
    // intake route is unreachable, fall back to the pilot mailbox seam.
    try {
      const response = await fetch('/api/pilot/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sell: form.sell.trim(),
          reach: form.reach.trim(),
          qualified: form.qualified.trim(),
          email: form.email.trim(),
          companyWebsite: '',
        }),
      });
      if (!response.ok) throw new Error(`intake ${response.status}`);
      setSubmitted(true);
    } catch {
      const body = [
        `What we sell: ${form.sell.trim()}`,
        `Whom we want to reach: ${form.reach.trim()}`,
        `What makes a meeting qualified: ${form.qualified.trim()}`,
        `Reply to: ${form.email.trim()}`,
      ].join('\n\n');
      window.location.href =
        'mailto:don@donmatthews.live?subject=' +
        encodeURIComponent('Apply for the APEX 30-day pilot') +
        '&body=' +
        encodeURIComponent(body);
      setSubmitted(true);
    } finally {
      setSubmitting(false);
    }
  };

  const field = (
    key: keyof PilotForm,
    label: string,
    placeholder: string,
    multiline = false,
  ) => (
    <div className="pl-field">
      <label htmlFor={`pilot-${key}`}>{label}</label>
      {multiline ? (
        <textarea
          id={`pilot-${key}`}
          rows={3}
          value={form[key]}
          placeholder={placeholder}
          aria-invalid={Boolean(errors[key])}
          aria-describedby={errors[key] ? `pilot-${key}-error` : undefined}
          onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        />
      ) : (
        <input
          id={`pilot-${key}`}
          type={key === 'email' ? 'email' : 'text'}
          autoComplete={key === 'email' ? 'email' : undefined}
          value={form[key]}
          placeholder={placeholder}
          aria-invalid={Boolean(errors[key])}
          aria-describedby={errors[key] ? `pilot-${key}-error` : undefined}
          onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        />
      )}
      {errors[key] && (
        <p className="pl-field-error" id={`pilot-${key}-error`} role="alert">
          {errors[key]}
        </p>
      )}
    </div>
  );

  return (
    <div className="pl-shell">
      <header className="pl-header">
        <nav className="pl-container pl-nav" aria-label="APEX public navigation">
          <button
            className="pl-brand"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
            aria-label="APEX home"
          >
            <span className="pl-brand-mark" aria-hidden="true" />
            <span className="pl-brand-name">APEX</span>
          </button>
          <div className="pl-nav-links">
            <a href="#workflow" onClick={(event) => goToSection(event, 'workflow')}>Workflow</a>
            <a href="#pilot" onClick={(event) => goToSection(event, 'pilot')}>Pilot</a>
            <a href="#plans" onClick={(event) => goToSection(event, 'plans')}>Plans</a>
            <a className="pl-nav-apply" href="#pilot" onClick={(event) => goToSection(event, 'pilot')}>
              Apply for the 30-day pilot
            </a>
            <button className="pl-nav-operator" onClick={onOperatorLogin}>
              <LockKeyhole size={14} aria-hidden="true" /> Operator sign-in
            </button>
          </div>
        </nav>
      </header>

      <main>
        <section className="pl-container pl-hero">
          <div className="pl-hero-copy">
            <p className="pl-eyebrow">Managed pipeline · Autonomous AI workforce</p>
            <h1>
              From target account to <span className="pl-h1-accent">qualified meeting.</span>
            </h1>
            <p className="pl-lede">
              Apex researches your market, qualifies prospects, and manages approved outreach
              and follow-up. Your team takes the meetings.
            </p>
            <div className="pl-hero-actions">
              <button className="pl-btn-primary" onClick={() => scrollTo('pilot')}>
                Apply for the 30-day pilot <ArrowRight size={16} aria-hidden="true" />
              </button>
              <button className="pl-btn-secondary" onClick={() => scrollTo('workflow')}>
                Watch the workflow
              </button>
            </div>
            {/* CONFIRM TERMS before publishing this price line live. */}
            <p className="pl-price-line">
              $1,750 one time. Credited toward your first full month if you continue.
            </p>
            <p className="pl-trust">
              <ShieldCheck size={15} aria-hidden="true" /> Human approval before anything is
              sent. No annual contract for the pilot.
            </p>
          </div>

          <div className="pl-hero-preview" aria-label="Workflow preview (simulation)">
            <p className="pl-sim-label">Simulation</p>
            <ol>
              {WORKFLOW_STEPS.map((s, i) => (
                <li key={s.id} className={i === stepIndex ? 'is-active' : ''}>
                  <button onClick={() => setStepIndex(i)} aria-current={i === stepIndex}>
                    <span className="pl-step-num">{i + 1}</span> {s.label}
                  </button>
                </li>
              ))}
            </ol>
            <p className="pl-hero-preview-title">{step.title}</p>
            <p>{step.body}</p>
          </div>
        </section>

        <section className="pl-container pl-section" id="workflow" aria-labelledby="workflow-h">
          <p className="pl-eyebrow">How it works</p>
          <h2 id="workflow-h">One account, four steps.</h2>
          <p className="pl-sim-note">
            <strong>Simulation:</strong> fictional account, illustrative messages. Nothing is
            sent from this page.
          </p>
          <div className="pl-tabs" role="tablist" aria-label="Workflow steps">
            {WORKFLOW_STEPS.map((s, i) => (
              <button
                key={s.id}
                ref={(el) => {
                  tabRefs.current[i] = el;
                }}
                role="tab"
                id={`tab-${s.id}`}
                aria-selected={i === stepIndex}
                aria-controls={`panel-${s.id}`}
                tabIndex={i === stepIndex ? 0 : -1}
                className={i === stepIndex ? 'is-selected' : ''}
                onClick={() => setStepIndex(i)}
                onKeyDown={(e) => onTabKeyDown(e, i)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <div
            className="pl-panel"
            role="tabpanel"
            id={`panel-${step.id}`}
            aria-labelledby={`tab-${step.id}`}
          >
            <h3>{step.title}</h3>
            <p>{step.body}</p>
            <details>
              <summary>Full detail</summary>
              <p>{step.detail}</p>
            </details>
          </div>
        </section>

        <section className="pl-container pl-section" aria-labelledby="evidence-h">
          <p className="pl-eyebrow">Evidence</p>
          <h2 id="evidence-h">What a handoff looks like.</h2>
          <p>
            Anonymized sample only. We publish measured performance only with a source, time
            window, and stated definition; no live results are claimed on this page.
          </p>
          <div className="pl-evidence-grid">
            <article className="pl-card">
              <h3><Search size={16} aria-hidden="true" /> Sample account brief</h3>
              <p className="pl-sample-label">Anonymized sample</p>
              <ul>
                <li>Regional services firm, owner-led, multiple locations.</li>
                <li>Decision maker identified by role; contact verified before outreach.</li>
                <li>Fit: high-value jobs, after-hours inquiries, thin follow-up coverage.</li>
              </ul>
            </article>
            <article className="pl-card">
              <h3><CalendarCheck size={16} aria-hidden="true" /> Sample handoff</h3>
              <p className="pl-sample-label">Fictional example</p>
              <ul>
                <li>Meeting booked against the qualification criteria you approved.</li>
                <li>Brief, approved messages, and reply thread attached.</li>
                <li>Your team walks in knowing why this account, and why now.</li>
              </ul>
            </article>
          </div>
        </section>

        <section className="pl-container pl-section" id="pilot" aria-labelledby="pilot-h">
          <div className="pl-pilot-card">
            <div>
              <p className="pl-eyebrow">30-day pilot</p>
              <h2 id="pilot-h">Put Apex to work on your market for 30 days.</h2>
              {/* CONFIRM TERMS before publishing this price line live. */}
              <p className="pl-price-line">
                $1,750 one time. Credited toward your first full month if you continue.
              </p>
              <ol className="pl-pilot-steps">
                <li>Agree the market and qualification criteria.</li>
                <li>Approve messaging and channels.</li>
                <li>Apex works the opportunities with your approval gates.</li>
                <li>Review the results together and decide.</li>
              </ol>
            </div>
            <form className="pl-form" onSubmit={submitPilot} noValidate>
              {field('sell', 'What do you sell?', 'e.g. Commercial roofing replacements')}
              {field('reach', 'Whom do you want to reach?', 'e.g. Property managers in Dallas–Fort Worth', true)}
              {field('qualified', 'What makes a meeting qualified?', 'e.g. Decision maker, budget owner, project within 90 days', true)}
              {field('email', 'Work email', 'you@company.com')}
              <button className="pl-btn-primary" type="submit" disabled={submitting}>
                {submitting ? 'Submitting…' : 'Apply for the 30-day pilot'}
                {!submitting && <Send size={15} aria-hidden="true" />}
              </button>
              {submitted && (
                <p className="pl-form-status" role="status">
                  <Check size={15} aria-hidden="true" /> Application received. We reply to the
                  address you gave after review.
                </p>
              )}
              <p className="pl-form-note">
                <Mail size={14} aria-hidden="true" /> Answers go to the Apex team for guided
                onboarding review.
              </p>
            </form>
          </div>
        </section>

        <section className="pl-container pl-section" id="plans" aria-labelledby="plans-h">
          <p className="pl-eyebrow">Ongoing plans</p>
          <h2 id="plans-h">After the pilot.</h2>
          <div className="pl-plans">
            {PLANS.map((plan) => (
              <article className="pl-card pl-plan" key={plan.name}>
                <h3>{plan.name}</h3>
                <p className="pl-plan-price">
                  <strong>{plan.price}</strong> <span>{plan.per}</span>
                </p>
                <p>{plan.blurb}</p>
                <ul>
                  {plan.features.map((f) => (
                    <li key={f}><Check size={14} aria-hidden="true" /> {f}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
          <p className="pl-plans-note">
            Plan limits are confirmed with you during the pilot review, before you continue.
          </p>
        </section>
      </main>

      <footer className="pl-container pl-footer">
        <span>APEX · Autonomous AI Workforce</span>
        <nav className="pl-footer-links" aria-label="Legal">
          <a href="/privacy.html">Privacy</a>
          <a href="/terms.html">Terms</a>
        </nav>
        <button className="pl-nav-operator" onClick={onOperatorLogin}>
          <LockKeyhole size={14} aria-hidden="true" /> Operator sign-in
        </button>
      </footer>

      <div className="pl-sticky-cta">
        <button className="pl-btn-primary" onClick={() => scrollTo('pilot')}>
          Apply for the 30-day pilot
        </button>
      </div>
    </div>
  );
}
