import { ReviewedBadge } from '../review/Review.tsx';
import { useApi, type CompanyBooks } from '../api.ts';
import { useI18n } from '../i18n.tsx';
import { Dashboard } from '../dash/Dashboard.tsx';
import { fmt } from '../money.ts';
import { useGo } from '../sales/common.tsx';

/** The home page: one "Needs your attention" card at the top (what only you can do next), then the dashboard of widgets (web/src/dash). The setup checklist lives beside the bell. */
export function Home({ books, go }: { books: CompanyBooks; go: (m: string, sub?: string) => void }) {
  return (
    <>
      <ReviewedBadge books={books} go={go} />
      <NeedsAttention books={books} />
      <Dashboard books={books} />
    </>
  );
}

interface SideFigures { overdue: string; overdueCount: number; drafts: number }

/** Everything waiting for this person in one place: the accountant's requests, approvals, overdue invoices and bills, and drafts not yet issued. Shows nothing when nothing is waiting. */
function NeedsAttention({ books }: { books: CompanyBooks }) {
  const { t } = useI18n();
  const go = useGo(books.company.id);
  const id = books.company.id;
  const portalSkip = Boolean(books.portal?.firm) || books.portal?.tenantKind === 'company';
  const portal = useApi<{ openRequests: number; unreadLetters: number }>(portalSkip ? null : `/api/companies/${id}/portal/overview`);
  const appr = useApi<{ canApprove: boolean; toDecide: number; approvedToAction: number; corrections?: number }>(`/api/companies/${id}/approvals/waiting`);
  const sales = useApi<SideFigures>(`/api/companies/${id}/overview?side=sales`);
  const buys = useApi<SideFigures>(`/api/companies/${id}/overview?side=purchases`);
  const cur = books.company.currency ?? 'SAR';
  const rows: { key: string; id?: string; text: string; action: string; run: () => void }[] = [];
  if (portal.data?.openRequests) rows.push({ key: 'asked', id: 'home-portal', text: t('home.asked', { n: portal.data.openRequests }), action: t('home.openPortal'), run: () => go('Portal', 'overview') });
  else if (portal.data?.unreadLetters) rows.push({ key: 'report', id: 'home-portal', text: t('home.newReport'), action: t('home.openPortal'), run: () => go('Portal', 'overview') });
  const a = appr.data;
  if (a && (a.toDecide || a.corrections || (books.canPost && a.approvedToAction))) {
    const parts = [a.toDecide > 0 && t('home.toApprove', { n: a.toDecide }), books.canPost && a.approvedToAction > 0 && t('home.approvedToAction', { n: a.approvedToAction }), (a.corrections ?? 0) > 0 && t('appr.attCorrectionsHint', { n: a.corrections! })].filter(Boolean);
    rows.push({ key: 'appr', id: 'home-approvals', text: parts.join(' '), action: t('home.openApprovals'), run: () => go('Approvals', 'waiting') });
  }
  if (sales.data?.overdueCount) rows.push({ key: 'od', text: t('needs.overdueInvoices', { n: sales.data.overdueCount, amount: fmt(sales.data.overdue), cur }), action: t('ov.open'), run: () => go('Sales', 'invoices', undefined, 'overdue') });
  if (buys.data?.overdueCount) rows.push({ key: 'bd', text: t('needs.billsPastDue', { n: buys.data.overdueCount, amount: fmt(buys.data.overdue), cur }), action: t('ov.open'), run: () => go('Purchases', 'bills', undefined, 'overdue') });
  if (sales.data?.drafts) rows.push({ key: 'ds', text: t('ov.draftInvoices', { n: sales.data.drafts }), action: t('ov.open'), run: () => go('Sales', 'invoices', undefined, 'draft') });
  if (buys.data?.drafts) rows.push({ key: 'db', text: t('ov.draftBills', { n: buys.data.drafts }), action: t('ov.open'), run: () => go('Purchases', 'bills', undefined, 'draft') });
  if (rows.length === 0) return null;
  return (
    <section className="card needs" id="home-needs" aria-label={t('needs.title')}>
      <h2>{t('needs.title')} <span className="badge warn">{rows.length}</span></h2>
      <ul>
        {rows.map((r) => (
          <li key={r.key} id={r.id}><span>{r.text}</span><button className="b small" onClick={r.run}>{r.action}</button></li>
        ))}
      </ul>
    </section>
  );
}
