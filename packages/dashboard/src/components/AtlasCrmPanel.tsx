import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, BookUser, Building2, CircleDollarSign, LineChart } from 'lucide-react';
import { api, type CrmDeal } from '../lib/api.js';
import { DueTodayPanel } from './CrmOperatorPanels.js';
import { atlasPipelineRows, atlasAttentionDeals } from './atlas-crm-model.js';

type Destination = 'contacts' | 'companies' | 'deals' | 'reporting' | 'leads';
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const count = new Intl.NumberFormat('en-US');
const muted = 'text-sm text-[var(--color-apex-muted)]';
const panel = 'glass-card min-w-0 p-4 sm:p-5';
const link = 'inline-flex items-center gap-2 rounded-md border border-[var(--color-apex-line)] px-3 py-2 text-sm font-semibold hover:border-[var(--color-apex-brass)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-apex-brass)]';

function value(data: number | undefined, pending: boolean, format: (input: number) => string = (n) => count.format(n)) {
  return data === undefined ? (pending ? 'Loading…' : 'Unavailable') : format(data);
}

export function AtlasCrmPanel({ onNavigate, onOpenContact }: {
  onNavigate: (page: Destination) => void;
  onOpenContact: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const saveNextStep = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) => api.crm.deals.update(id, { nextStep: text.trim() }),
    onSuccess: async () => {
      await Promise.all(['crm-pipeline', 'crm-deals', 'crm-contact', 'crm-company'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [key] })));
      setSaved(true);
      setEdit(null);
    },
  });
  const board = useQuery({ queryKey: ['crm-pipeline'], queryFn: () => api.crm.pipeline() });
  const contacts = useQuery({
    queryKey: ['crm-report-contacts', undefined],
    queryFn: () => api.crm.reporting.contacts(),
  });
  const companies = useQuery({
    queryKey: ['crm-companies', 'atlas-count'],
    queryFn: () => api.crm.companies.list({ limit: 1 }),
  });
  const upcoming = board.data ? atlasAttentionDeals(board.data) : [];
  const stages = board.data ? atlasPipelineRows(board.data) : [];
  const stat = [
    { label: 'Contacts', icon: BookUser, value: value(contacts.data?.total, contacts.isPending), page: 'contacts' },
    { label: 'Companies', icon: Building2, value: value(companies.data?.total, companies.isPending), page: 'companies' },
    { label: 'Open deals', icon: CircleDollarSign, value: value(board.data?.open.count, board.isPending), page: 'deals' },
    { label: 'Open pipeline value', icon: LineChart, value: value(board.data?.open.totalUsd, board.isPending, (n) => money.format(n)), page: 'deals' },
  ] as const;

  function openDealContact(deal: CrmDeal) {
    if (deal.contactId) onOpenContact(deal.contactId);
    else onNavigate('deals');
  }

  return (
    <div className="grid min-w-0 gap-4">
      <section className={panel} aria-labelledby="atlas-overview">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[var(--color-apex-brass)]">Relationship workspace</p>
        <h2 id="atlas-overview" className="my-1 text-2xl font-bold">Run your pipeline from Atlas</h2>
        <p className={muted}>Follow up with contacts, see where deals stand, and open the APEX records behind the numbers.</p>
        <nav aria-label="Atlas CRM actions" className="mt-4 flex flex-wrap gap-2">
          <button type="button" className={link} onClick={() => onNavigate('contacts')}>Contact book <ArrowRight size={14} /></button>
          <button type="button" className={link} onClick={() => onNavigate('deals')}>Deal board <ArrowRight size={14} /></button>
          <button type="button" className={link} onClick={() => onNavigate('leads')}>Prospects <ArrowRight size={14} /></button>
          <button type="button" className={link} onClick={() => onNavigate('reporting')}>CRM activity reports <ArrowRight size={14} /></button>
        </nav>
      </section>

      <section aria-label="CRM totals" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {stat.map(({ label, icon: Icon, value: amount, page }) => (
          <button key={label} type="button" className={`${panel} text-left hover:outline hover:outline-1 hover:outline-[var(--color-apex-brass)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-apex-brass)]`} onClick={() => onNavigate(page)}>
            <span className={`flex items-center gap-2 ${muted}`}><Icon size={16} aria-hidden="true" />{label}</span>
            <span className="mt-2 block break-words text-2xl font-bold tabular-nums">{amount}</span>
          </button>
        ))}
      </section>

      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
        <DueTodayPanel onOpenContact={onOpenContact} />
        <section className={panel} aria-labelledby="atlas-next-steps">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="atlas-next-steps" className="text-base font-bold">Deals to review</h2>
            <button type="button" className={link} onClick={() => onNavigate('deals')}>Open deal board <ArrowRight size={14} /></button>
          </div>
          <p className={`mt-1 ${muted}`}>Open deals missing a next step, with the nearest close dates first.</p>
          {board.isPending && <p className={`mt-3 ${muted}`} role="status">Loading deals…</p>}
          {board.isError && <p className={`mt-3 ${muted}`} role="status">Deal data is unavailable. <button type="button" className="underline" onClick={() => void board.refetch()}>Retry</button></p>}
          {board.isSuccess && upcoming.length === 0 && <p className={`mt-3 ${muted}`}>{board.data.open.count === 0 ? 'No open deals yet.' : 'Every open deal has a next step.'}</p>}
          {saved && <p className={`mt-3 ${muted}`} role="status">Next step saved to the deal.</p>}
          {upcoming.length > 0 && <ul className="mt-2 divide-y divide-[var(--color-apex-line)]">
            {upcoming.map((deal) => (
              <li key={deal.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="min-w-0 flex-1 basis-36 break-words">
                  <p className="font-semibold">{deal.name}</p>
                  <p className={muted}>{[deal.companyName || deal.contactName, deal.stageName || 'Unassigned', deal.expectedCloseChicago && `closes ${deal.expectedCloseChicago}`].filter(Boolean).join(' · ')}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={link} disabled={saveNextStep.isPending} onClick={() => { saveNextStep.reset(); setSaved(false); setEdit({ id: deal.id, text: '' }); }}>Add next step</button>
                  <button type="button" className={link} onClick={() => openDealContact(deal)}>{deal.contactId ? 'Open contact' : 'View pipeline'} <ArrowRight size={14} /></button>
                </div>
                {edit?.id === deal.id && (
                  <form className="flex w-full flex-wrap items-end gap-2" onSubmit={(event) => {
                    event.preventDefault();
                    if (edit.text.trim() && !saveNextStep.isPending) saveNextStep.mutate(edit);
                  }}>
                    <label className={`min-w-0 grow basis-40 ${muted}`}>
                      Next step for {deal.name}
                      <input autoFocus className="mt-1 w-full rounded-md border border-[var(--color-apex-line)] bg-transparent px-3 py-2 text-[var(--color-apex-text)]" maxLength={300} value={edit.text} onChange={(event) => setEdit({ id: deal.id, text: event.target.value })} disabled={saveNextStep.isPending} required />
                    </label>
                    <button type="submit" className={link} disabled={!edit.text.trim() || saveNextStep.isPending}>{saveNextStep.isPending ? 'Saving…' : 'Save next step'}</button>
                    <button type="button" className={link} disabled={saveNextStep.isPending} onClick={() => setEdit(null)}>Cancel</button>
                    {saveNextStep.isError && <p className="w-full text-sm" role="alert">{saveNextStep.error instanceof Error ? saveNextStep.error.message : 'Could not save the next step.'}</p>}
                  </form>
                )}
              </li>
            ))}
          </ul>}
        </section>
      </div>

      <section className={panel} aria-labelledby="atlas-pipeline">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="atlas-pipeline" className="text-base font-bold">Open pipeline by stage</h2>
          <button type="button" className={link} onClick={() => onNavigate('deals')}>Manage stages and deals <ArrowRight size={14} /></button>
        </div>
        {board.isPending && <p className={`mt-3 ${muted}`}>Loading pipeline…</p>}
        {board.isError && <p className={`mt-3 ${muted}`}>Pipeline data is unavailable.</p>}
        {board.isSuccess && stages.length === 0 && <p className={`mt-3 ${muted}`}>No pipeline stages to display.</p>}
        {stages.length > 0 && <dl className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {stages.map((stage) => (
            <div key={stage.id} className="min-w-0 rounded-lg border border-[var(--color-apex-line)] p-3">
              <dt className="break-words text-sm font-medium">{stage.name}</dt>
              <dd className={`mt-1 tabular-nums ${muted}`}>{count.format(stage.dealCount)} open · {money.format(stage.totalUsd)}</dd>
            </div>
          ))}
        </dl>}
      </section>
    </div>
  );
}
