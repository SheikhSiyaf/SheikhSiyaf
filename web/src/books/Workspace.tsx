// A client's books: left sidebar of modules (the open one shows its sub-pages), top bar, and the page.
// Address: /c/<company>/<Module>/<sub-page>/<item>/<extra>
import { Checklists } from '../hrm/Checklists.tsx';
import { StaffOverview } from '../hrm/StaffCosts.tsx';
import { Saudization } from '../hrm/Saudization.tsx';
import { SentClaims } from '../expenses/SentClaims.tsx';
import { BalanceSheet, CashFlow, OmanVatReturn, OwnerSummary, TaxSummary, VatReturnSheet } from './Statements.tsx';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useApi, type CompanyBooks, type Me } from '../api.ts';
import { useI18n, useLocalName, type Key } from '../i18n.tsx';
import { navigate } from '../router.ts';
import { ErrorNote, Loading, Sidebar, TopControls } from '../ui.tsx';
import { Home } from './Home.tsx';
import { Journal } from './Journal.tsx';
import { Reports } from './Reports.tsx';
import { Vat } from './Vat.tsx';
import { DOC_PAGES, NAV, groupOf, hiddenFor, isModuleBuilt, menuSubs, moduleOf, moreSubs, navFor, subsFor } from './nav.ts';
import { Icon } from '../icons.tsx';
import { QuickSearch } from './QuickSearch.tsx';
import { Calendar } from '../calendar/Calendar.tsx';
import { Portal } from '../portal/Portal.tsx';
import { EInvoicing } from '../sales/EInvoicing.tsx';
import { ZatcaMonitor } from '../sales/ZatcaMonitor.tsx';
import { Approvals as ApprovalsHub } from '../approvals/Approvals.tsx';
import { CashForecast } from './Forecast.tsx';
import { ImportData } from './ImportData.tsx';
import { GoLive } from './GoLive.tsx';
import { accessTo } from '../../../src/books/modules.ts';
import { Overview } from '../sales/Overview.tsx';
import { ContactList, ContactPage } from '../sales/Contacts.tsx';
import { DocEditor, DocList, DocView } from '../sales/Documents.tsx';
import { PaymentForm, PaymentList, PaymentView } from '../sales/Payments.tsx';
import { ExpensesOverview } from '../expenses/Overview.tsx';
import { RecurringForm, RecurringList } from '../expenses/Recurring.tsx';
import { Categories } from '../expenses/Categories.tsx';
import { PettyCashList, PettyCashFund } from '../expenses/PettyCash.tsx';
import { ExpensesByCategory, ExpensesByPayee } from '../expenses/Reports.tsx';
import { Approvals } from '../expenses/Approvals.tsx';
import { ContactLedgers, CostCentreLedger, GeneralLedger } from '../ledger/Ledger.tsx';
import { ChartOfAccounts, CostCentres } from '../ledger/Setup.tsx';
import { ReportFrame } from '../print/Print.tsx';
import { ProjectList, ProjectPage, ProjectReport } from '../projects/Projects.tsx';
import { EmployeeList, EmployeePage } from '../hrm/Employees.tsx';
import { Activities, Campaigns, Leads, PipelinePage } from '../crm/Crm.tsx';
import { Review } from '../review/Review.tsx';
import { Attendance, EndOfService, HrDocuments, HrOverview, Leave, Loans, Payroll } from '../hrm/Hrm.tsx';
import { BankAccountForm, BankAccountList, BankAccountPage, ImportStatement, Reconcile, ReviewStatement, Rules } from '../bank/Bank.tsx';
import { ItemList, ItemPage, NoteEditor, NoteList, StockValue } from '../inventory/Inventory.tsx';
import { GatePass } from '../inventory/GatePass.tsx';
import { CountEditor, CountList, PriceListEditor, PriceLists, TransferEditor, TransferList, Warehouses } from '../inventory/StockDepth.tsx';
import { AssetPage, AssetRegister, Depreciation } from '../assets/Assets.tsx';
import { FoodSale, FoodSales, MenuList, RecipePage } from '../restaurant/Restaurant.tsx';
import { PosImport } from '../restaurant/PosImport.tsx';
import { WarehouseDesk } from '../inventory/Warehouse.tsx';
import { EmailsSent } from '../sales/DocEmail.tsx';
import { AuditLog } from '../settings/AuditLog.tsx';
import { OnlinePayments } from '../sales/OnlinePayments.tsx';
import { Rentals } from '../rentals/Rentals.tsx';
import { Rooms } from '../rooms/Rooms.tsx';
import { Settings } from '../settings/Settings.tsx';
import { Manpower } from '../manpower/Manpower.tsx';
import { Logistics } from '../logistics/Logistics.tsx';
import { Production } from '../production/Production.tsx';
import { Retail } from '../retail/Retail.tsx';
import { MpReports } from '../manpower/ManpowerDemoPages.tsx';
import { Ownership } from '../ownership/Ownership.tsx';
import { useDemoSite } from '../pages/DemoSite.tsx';
import { Budgets, RecurringInvoices, Reminders, Statements } from '../sales/Tools.tsx';
import { Commissions } from '../sales/Commission.tsx';
import { WriteOffs } from '../sales/WriteOffs.tsx';
import { Financing } from './Financing.tsx';
import { Bell } from './Notifications.tsx';
import { ChecklistButton } from './Checklist.tsx';
import { Counter } from '../inventory/Counter.tsx';
import { CurrencyRates, CurrencyRevaluation } from '../ledger/Currencies.tsx';
import { GuideButton, SetupGate } from '../setup/Setup.tsx';

export const MODULES = NAV.map((m) => m.key);

export function Workspace({ me, companyId, path, onSignOut }: { me: Me; companyId: string; path: string; onSignOut: () => void }) {
  const { t, setTaxName } = useI18n();
  const local = useLocalName();
  const books = useApi<CompanyBooks>(`/api/companies/${companyId}`);
  // The company's logo (when it has one) goes on the company card in the sidebar; Settings > Company tells us when it changes.
  const branding = useApi<{ logo: { sha256: string } | null }>(`/api/companies/${companyId}/branding`);
  useEffect(() => { const f = () => branding.reload(); window.addEventListener('nb-branding', f); return () => window.removeEventListener('nb-branding', f); }, [branding.reload]);
  const logoUrl = branding.data?.logo ? `/api/companies/${companyId}/logo?v=${branding.data.logo.sha256.slice(0, 12)}` : null;
  // A company outside Saudi Arabia names its own tax (GST, sales tax ...): every screen and printout of this company says that name instead of VAT.
  const taxName = books.data?.company.taxName;
  useEffect(() => { setTaxName(taxName ?? 'VAT'); return () => setTaxName('VAT'); }, [taxName]);
  const demoSite = useDemoSite();
  const [, , , modKey, subKey, rawItem, extra, extra2] = path.split('/');
  const item = rawItem === '-' ? undefined : rawItem;
  const mod = moduleOf(modKey ?? 'Home');
  const b = books.data;
  const perms = b?.access?.permissions;
  const hide = b?.hiddenPages ?? [];
  // The page asked for, or the first one in the menu that this job title may open (pages need not be in the menu to be opened).
  // A company outside Saudi Arabia has no VAT return or VAT summary (the Saudi pages are hidden): an old link, shortcut or checklist item opens its tax summary instead.
  const asked = mod.key === 'Reports' && (subKey === 'vat-return' || subKey === 'vat-summary') && hide.includes(`Reports/${subKey}`) && !hide.includes('Reports/tax-summary') ? 'tax-summary' : subKey;
  const sub = subsFor(mod, perms, hide).find((s) => s.key === asked) ?? menuSubs(mod, perms, hide)[0] ?? mod.subs[0];
  const subBlocked = Boolean(b?.access && sub && mod.subs.find((s) => s.key === subKey && s.needs && accessTo(perms, s.needs) === 'none'));
  const goModule = (m: string, s?: string) => navigate(`/c/${companyId}/${m}${s ? `/${s}` : ''}`);
  const title = mod.key === 'Home' ? t('home.greeting', { name: me.user.name.split(' ')[0]! })
    : sub ? t(`sub.${sub.key}` as Key) : t(`mod.${mod.key}` as Key);

  // Which module's sub-menu is open in the sidebar. Opening a module shows its pages; pressing it again closes it.
  const [open, setOpen] = useState<string | null>(mod.key);
  useEffect(() => { setOpen(mod.key); }, [mod.key]);
  // Phones: the menu is a sheet opened from the "More" tab; it closes when you go somewhere.
  const [sheet, setSheet] = useState(false);
  useEffect(() => { setSheet(false); }, [mod.key, subKey]);
  // Keep the open module and its pages in view when the menu is longer than the screen.
  useEffect(() => {
    const el = document.querySelector('nav.side .side-items .subnav') ?? document.querySelector('nav.side .side-items button.on');
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, mod.key]);
  const onModule = (m: (typeof NAV)[number]) => {
    if (m.subs.length === 0) { goModule(m.key); return; }
    if (open === m.key) { setOpen(null); return; }        // second press closes it
    setOpen(m.key);
    if (m.key !== mod.key) goModule(m.key);               // a different module: open it and go to its first page
  };

  // The menu lists a module's main pages; the page you are on is listed too, even when it is one of the others.
  const subMenu = (m: (typeof NAV)[number], where: 'side' | 'top') => m.subs.length > 0 && (
    <div className={where === 'side' ? 'subnav' : 'subtabs'} role="navigation" aria-label={t(`mod.${m.key}` as Key)}>
      {subsFor(m, perms, hide).filter((s) => s.menu || (m.key === mod.key && s.key === sub?.key)).map((s, i, all) => (
        <Fragment key={s.key}>
        {where === 'side' && s.cap && all.findIndex((x) => x.cap) !== -1 && <div className="subcap">{t(`subg.${s.cap}` as Key)}</div>}
        <button className={`${m.key === mod.key && s.key === sub?.key ? 'on' : ''} ${s.built ? '' : 'soon'}`}
          aria-current={m.key === mod.key && s.key === sub?.key ? 'page' : undefined}
          onClick={() => goModule(m.key, s.key)}>
          {t(`sub.${s.key}` as Key)}
        </button>
        </Fragment>
      ))}
    </div>
  );

  // Counter roles (POS users) see only their counters: no books menu.
  if (b?.access?.posMode) return <Counter me={me} books={b} path={path} onSignOut={onSignOut} />;

  const withPages = (list: typeof NAV) => list.filter((m) => m.subs.length === 0 || subsFor(m, perms, hide).length > 0);   // a module whose pages are all left out for this person is not listed
  const menu = b ? withPages(navFor(b.company.modules, b.access?.permissions, [...hiddenFor(b.portal?.tenantKind), ...(b.hiddenModules ?? [])])) : NAV.filter((m) => m.key === 'Home');
  const tabs = ['Home', 'Sales', 'Purchases', 'Bank'].map((k) => menu.find((m) => m.key === k)).filter((m): m is (typeof NAV)[number] => Boolean(m));
  return (
    <div className={`app has-tabbar${sheet ? ' sheet-open' : ''}`}>
      {b && me.user.kind !== 'owner' && <SetupGate books={b} onChanged={books.reload} />}
      <Sidebar subtitle={b ? local(b.company.name, b.company.nameAr) : ''} company={b ? { name: local(b.company.name, b.company.nameAr), currency: b.company.currency, logoUrl: logoUrl } : undefined} search={b && <QuickSearch books={b} />} user={me.user} roleLabel={b ? (b.access ? local(b.access.name, b.access.nameAr ?? null) : t(`role.${b.role}`)) : undefined} onSignOut={onSignOut}>
        {(b ? withPages(navFor(b.company.modules, b.access?.permissions, [...hiddenFor(b.portal?.tenantKind), ...(b.hiddenModules ?? [])])) : NAV.filter((m) => m.key === 'Home')).map((m, i, all) => (
          <div key={m.key}>
            {(i === 0 || groupOf(all[i - 1]!.key) !== groupOf(m.key)) && <div className="side-group">{t(`navg.${groupOf(m.key)}` as Key)}</div>}
            <button className={`${m.key === mod.key ? 'on' : ''} ${isModuleBuilt(m) ? '' : 'soon'}`} aria-current={m.key === mod.key && !sub ? 'page' : undefined}
              aria-expanded={m.subs.length ? open === m.key : undefined} onClick={() => onModule(m)}>
              <Icon name={m.key} /><span className="side-label">{t(`mod.${m.key}` as Key)}</span>{m.subs.length > 0 && <span className="chev" aria-hidden="true">{open === m.key ? '▾' : '▸'}</span>}
            </button>
            {open === m.key && subMenu(m, 'side')}
          </div>
        ))}
        {demoSite && <button id="demo-switch" className="side-extra" onClick={() => navigate('/demo')}>▶ {t('demoSite.switch')}</button>}
        {me.canManageUsers && <button id="manage-users" className="side-extra" onClick={() => navigate(`/admin/clients/${companyId}`)}><span className="side-label">{t('side.manageUsers')}</span></button>}
      </Sidebar>
      <main>
        <div className="top">
          <h1>{title}</h1>
          <div id="banner-slot" className="banner-slot" />
          <TopControls keep={b && <Bell books={b} />}>
            {me.user.kind === 'firm_staff' && <button className="b" onClick={() => navigate('/')}>{t('clients.back')}</button>}
            {b && me.user.kind !== 'owner' && <GuideButton guide={mod.key} />}
            {b && me.user.kind !== 'owner' && <ChecklistButton books={b} />}
          </TopControls>
        </div>
        {subMenu(mod, 'top')}
        {b && moreSubs(mod, perms, hide).length > 0 && (
          <div className="morelinks" id="more-links" role="navigation" aria-label={t('more.in', { module: t(`mod.${mod.key}` as Key) })}>
            <span className="mut small">{t('more.in', { module: t(`mod.${mod.key}` as Key) })}</span>
            {moreSubs(mod, perms, hide).map((s) => (
              <button key={s.key} className={s.key === sub?.key ? 'on' : ''} aria-current={s.key === sub?.key ? 'page' : undefined} onClick={() => goModule(mod.key, s.key)}>{t(`sub.${s.key}` as Key)}</button>
            ))}
          </div>
        )}
        {books.error && <ErrorNote error={books.error} onRetry={books.reload} />}
        {!b ? <Loading /> : (
          <>
            {!b.canPost && !['Review', 'Portal', 'Calendar', 'Approvals', 'Settings'].includes(mod.key) && <div className="notice warn">{t('viewOnly')}</div>}
            {b.access && (accessTo(b.access.permissions, mod.key) === 'none' || subBlocked) ? (
              <div className="card"><h2>{t('access.noneTitle')}</h2><p className="mut">{t('access.noneText', { role: local(b.access.name, b.access.nameAr ?? null) })}</p>
                <button className="b p" onClick={() => goModule('Home')}>{t('mod.Home')}</button></div>
            ) : <>
            {b.access && b.canPost && accessTo(b.access.permissions, mod.key) === 'view' && <div className="notice small">{t('roleAccess', { role: local(b.access.name, b.access.nameAr ?? null), level: t(`access.${accessTo(b.access.permissions, mod.key)}` as Key) })}</div>}
            <Page books={{ ...b, canPost: b.canPost && accessTo(b.access?.permissions, mod.key) === 'edit' }} module={mod.key} sub={sub?.key ?? ''} built={sub?.built ?? true} item={item} extra={extra} extra2={extra2} reloadBooks={books.reload} goModule={goModule} />
            </>}
          </>
        )}
      </main>
      {/* Phones only (hidden on wider screens by the stylesheet): the four places used every day, and the full menu behind "More". */}
      <nav className="tabbar" id="tabbar" aria-label={t('tab.label')}>
        {tabs.map((m) => (
          <button key={m.key} className={!sheet && m.key === mod.key ? 'on' : ''} aria-current={!sheet && m.key === mod.key ? 'page' : undefined} onClick={() => { setSheet(false); goModule(m.key); }}>
            <Icon name={m.key} size={22} /><span>{t(`mod.${m.key}` as Key)}</span>
          </button>
        ))}
        <button id="tab-more" className={sheet ? 'on' : ''} aria-expanded={sheet} onClick={() => setSheet(!sheet)}>
          <Icon name="More" size={22} /><span>{t('tab.more')}</span>
        </button>
      </nav>
    </div>
  );
}

function Page({ books, module, sub, built, item, extra, extra2, reloadBooks, goModule }: {
  books: CompanyBooks; module: string; sub: string; built: boolean; item?: string; extra?: string; extra2?: string; reloadBooks: () => void; goModule: (m: string, s?: string) => void;
}): ReactNode {
  const { t, has } = useI18n();
  if (!built) {
    return (
      <div className="card">
        <h2>{t('soon.title', { module: t(`sub.${sub}` as Key) })}</h2>
        <p className="mut">{has(`soonSub.${sub}`) ? t(`soonSub.${sub}` as Key) : t(`soon.${module}` as Key)}</p>
      </div>
    );
  }
  const side = module === 'Purchases' ? 'purchases' : 'sales';
  switch (module) {
    case 'Home': return <Home books={books} go={goModule} />;
    case 'Journal': return <Journal books={books} sub={sub} reloadBooks={reloadBooks} go={(s) => goModule('Journal', s)} />;
    case 'Reports': {
      if (sub === 'customer-statements' || sub === 'supplier-statements') {
        const sd = sub === 'customer-statements' ? 'sales' : 'purchases';
        return (
          <>
            <Statements key={`${sd}${item ?? ''}`} books={books} side={sd} id={item} />
            {sd === 'sales' && <div id="st-reminders" style={{ marginTop: 18 }}><h3>{t('sub.reminders')}</h3><Reminders books={books} /></div>}
          </>
        );
      }
      if (sub === 'manpower-reports') return <MpReports books={books} />;
      if (sub === 'cash-forecast') return <CashForecast books={books} />;
      if (sub === 'budgets') return <Budgets key={item ?? ''} books={books} id={item} />;
      const page = sub === 'owner-summary' ? <OwnerSummary books={books} /> : sub === 'balance-sheet' ? <BalanceSheet books={books} /> : sub === 'cash-flow' ? <CashFlow books={books} />
        : sub === 'vat-return' ? <VatReturnSheet books={books} />
        : sub === 'tax-summary' ? (books.company.country === 'OM' ? <OmanVatReturn books={books} /> : <TaxSummary books={books} />)
        : sub === 'vat-summary' ? <Vat books={books} /> : sub === 'expenses-by-category' ? <ExpensesByCategory books={books} />
        : sub === 'expenses-by-payee' ? <ExpensesByPayee books={books} /> : <Reports books={books} sub={sub} />;
      return <ReportFrame key={sub} books={books} title={t(`sub.${sub}` as Key)} kind={sub}>{page}</ReportFrame>;
    }
    case 'Ledger':
      if (sub === 'chart-of-accounts') return <ChartOfAccounts books={books} onChanged={reloadBooks} />;
      if (sub === 'currencies') return <CurrencyRates books={books} />;
      if (sub === 'fx-revaluation') return <CurrencyRevaluation books={books} />;
      if (sub === 'go-live') return <GoLive books={books} />;
      if (sub === 'import-data') return <ImportData key={item ?? ''} books={books} initial={item} />;
      if (sub === 'cost-centres-setup') return <CostCentres books={books} onChanged={reloadBooks} />;
      if (sub === 'general-ledger') return <GeneralLedger key={item ?? ''} books={books} initial={item} />;
      if (sub === 'cost-centre-ledger') return <CostCentreLedger key={item ?? ''} books={books} initial={item} />;
      return <ContactLedgers key={`${sub}-${item ?? ''}`} books={books} role={sub.replace('-ledger', '') as 'customer' | 'supplier' | 'employee'} contactId={item} />;
    case 'Projects':
      if (sub === 'project-report') return <ProjectReport books={books} />;
      return item ? <ProjectPage key={item} books={books} id={item} /> : <ProjectList books={books} />;
    case 'Bank':
      if (sub === 'import') return <ImportStatement key={item ?? ''} books={books} bankId={item} />;
      if (sub === 'reconcile') return <Reconcile key={item ?? ''} books={books} bankId={item} />;
      if (sub === 'review') return <ReviewStatement key={item ?? ''} books={books} bankId={item} />;
      if (sub === 'rules') return <Rules books={books} />;
      if (item === 'new') return <BankAccountForm books={books} />;
      return item ? <BankAccountPage key={item} books={books} id={item} filter={extra} /> : <BankAccountList books={books} />;
    case 'Inventory':
    case 'Restaurant': {
      const mod = module as 'Inventory' | 'Restaurant';
      if (sub === 'warehouse-desk' || sub === 'stock-desk') return <WarehouseDesk key={sub} books={books} mod={mod} />;
      if ((sub === 'items' || sub === 'materials') && item === 'import') return <ImportData key="items" books={books} initial="items" only />;
      if (sub === 'food-sales') {
        if (item === 'new') return <FoodSale books={books} />;
        return item ? <DocView key={item} books={books} id={item} /> : <FoodSales books={books} />;
      }
      if (sub === 'pos-import') return <PosImport books={books} />;
      if (sub === 'menu') return item ? <RecipePage key={item} books={books} id={item} /> : <MenuList books={books} />;
      if (module === 'Inventory') {
        if (sub === 'gate-pass') return <GatePass books={books} />;
        if (sub === 'warehouses') return <Warehouses books={books} />;
        if (sub === 'stock-transfers') return item ? <TransferEditor key={item} books={books} id={item === 'new' ? undefined : item} /> : <TransferList books={books} />;
        if (sub === 'stock-counts') return item ? <CountEditor key={item} books={books} id={item === 'new' ? undefined : item} /> : <CountList books={books} />;
        if (sub === 'price-lists') return item ? <PriceListEditor key={item} books={books} id={item === 'new' ? undefined : item} /> : <PriceLists books={books} />;
      }
      const type = sub === 'grn' || sub === 'materials-in' ? 'grn' : sub === 'gdn' || sub === 'wastage' ? 'gdn' : null;
      if (type) {
        if (item === 'new') return <NoteEditor key={`new-${sub}-${extra ?? ''}`} books={books} type={type} presetItemId={extra} mod={mod} />;
        return item ? <NoteEditor key={item} books={books} type={type} id={item} mod={mod} /> : <NoteList key={sub} books={books} type={type} mod={mod} />;
      }
      if (sub === 'stock-value' || sub === 'material-value') return <StockValue books={books} mod={mod} />;
      return item ? <ItemPage key={item} books={books} id={item} mod={mod} /> : <ItemList books={books} mod={mod} />;
    }
    case 'Assets':
      if (sub === 'depreciation') return <Depreciation books={books} />;
      return item ? <AssetPage key={item} books={books} id={item} /> : <AssetRegister books={books} />;
    case 'Rentals': return <Rentals books={books} sub={sub} item={item} />;
    case 'Rooms': return <Rooms books={books} sub={sub} item={item} />;
    case 'Settings': return sub === 'audit-log' ? <AuditLog books={books} /> : sub === 'zatca-integration' ? <EInvoicing books={books} /> : sub === 'zatca-monitor' ? <ZatcaMonitor books={books} /> : sub === 'email-log' ? <EmailsSent books={books} /> : <Settings books={books} sub={sub} onChanged={reloadBooks} />;
    case 'Ownership': return <Ownership books={books} sub={sub} />;
    case 'Review': return <Review books={books} sub={sub} item={item} />;
    case 'Portal': return <Portal books={books} sub={sub} item={item} extra={extra} />;
    case 'Calendar': return <Calendar books={books} sub={sub} />;
    case 'Approvals': return <ApprovalsHub books={books} sub={sub} />;
    case 'Manpower': return <Manpower books={books} sub={sub} />;
    case 'Logistics': return <Logistics books={books} sub={sub} />;
    case 'Production': return <Production books={books} sub={sub} />;
    case 'Retail': return <Retail books={books} sub={sub} />;
    case 'CRM':
      if (sub === 'leads') return <Leads books={books} id={item} />;
      if (sub === 'activities') return <Activities books={books} />;
      if (sub === 'campaigns') return <Campaigns books={books} />;
      return <PipelinePage books={books} id={item} />;
    case 'HRM':
      if (sub === 'employees') return item ? <EmployeePage key={`${item}${extra ?? ''}`} books={books} id={item} extra={extra} /> : <EmployeeList books={books} />;
      if (sub === 'overview') return <HrOverview books={books} />;
      if (sub === 'attendance') return <Attendance books={books} />;
      if (sub === 'leave') return <Leave books={books} />;
      if (sub === 'payroll') return <Payroll key={item ?? 'list'} books={books} id={item} />;
      if (sub === 'loans') return <Loans books={books} />;
      if (sub === 'end-of-service') return <EndOfService books={books} />;
      if (sub === 'hr-documents') return <HrDocuments books={books} />;
      if (sub === 'joiners') return <Checklists books={books} />;
      if (sub === 'staff-costs') return <StaffOverview books={books} />;
      if (sub === 'saudization') return <Saudization books={books} />;
      return null;
    case 'Expenses':
      if (sub === 'overview') return <ExpensesOverview books={books} />;
      if (sub === 'recurring') return item ? <RecurringForm key={item} books={books} id={item} /> : <RecurringList books={books} />;
      if (sub === 'petty-cash') return item ? <PettyCashFund key={item} books={books} id={item} /> : <PettyCashList books={books} onChanged={reloadBooks} />;
      if (sub === 'categories') return <Categories books={books} onAdded={reloadBooks} />;
      if (sub === 'approvals') return <Approvals books={books} />;
      if (sub === 'claims') {
        if (item === 'new') return <DocEditor key={`new-claim-${extra ?? ''}`} books={books} type="claim" presetContactId={extra} />;
        if (item) return <DocView key={item} books={books} id={item} />;
        return <><SentClaims books={books} /><DocList key={`claim-${extra ?? ''}`} books={books} type="claim" filter={extra} /></>;
      }
      if (sub === 'expenses') {
        if (item === 'new') return <DocEditor key={`new-expense-${extra ?? ''}`} books={books} type="expense" presetContactId={extra?.startsWith('acct:') ? undefined : extra} presetPaidFromId={extra?.startsWith('acct:') ? extra.slice(5) : undefined} />;
        if (item) return <DocView key={item} books={books} id={item} />;
        return <DocList key={`expense-${extra ?? ''}`} books={books} type="expense" filter={extra} />;
      }
      return null;
    case 'Sales':
    case 'Purchases': {
      if (sub === 'overview') return <Overview books={books} side={side} />;
      if (sub === 'online-payments') return <OnlinePayments books={books} />;
      if (sub === 'recurring-invoices') return <RecurringInvoices books={books} id={item} />;
      if (sub === 'commissions') return <Commissions books={books} />;
      if (sub === 'write-offs' && side === 'sales') return <WriteOffs books={books} item={item} extra={extra} extra2={extra2} />;
      if (sub === 'financing' && side === 'purchases') return <Financing books={books} item={item} />;
      if ((sub === 'customers' || sub === 'suppliers') && item === 'import') return <ImportData key={sub} books={books} initial={sub} only />;
      // Past and open invoices and bills: the same import, started from the list, with every kind one tap away (past documents need the migration open).
      if ((sub === 'invoices' || sub === 'bills') && item === 'import') return <ImportData key={sub} books={books} initial={sub === 'invoices' ? 'open-invoices' : 'open-bills'} />;
      if (sub === 'customers' || sub === 'suppliers') {
        return item ? <ContactPage key={item} books={books} side={side} id={item} /> : <ContactList books={books} side={side} />;
      }
      if (sub === 'payments-received' || sub === 'payments-made') {
        const dir = sub === 'payments-received' ? 'received' : 'made';
        // Paying money back goes the other way to its page: a customer refund is cash OUT on the sales page (0055).
        if (item === 'refund') {
          return <PaymentForm key={`refund-${extra}-${extra2}`} books={books} direction={dir === 'received' ? 'made' : 'received'}
            refund presetContactId={extra} presetDocId={extra2} />;
        }
        if (item === 'new') return <PaymentForm key={`${extra}-${extra2}`} books={books} direction={dir} presetContactId={extra} presetDocId={extra2} />;
        if (item === 'edit' && extra) return <PaymentForm key={`edit-${extra}`} books={books} direction={dir} editId={extra} />;
        return item ? <PaymentView key={item} books={books} direction={dir} id={item} /> : <PaymentList books={books} direction={dir} />;
      }
      const type = DOC_PAGES[sub];
      if (type) {
        if (item === 'new') return <DocEditor key={`new-${extra ?? ''}`} books={books} type={type} presetContactId={extra} />;
        if (item) return <DocView key={item} books={books} id={item} />;
        return <DocList key={`${type}-${extra ?? ''}`} books={books} type={type} filter={extra} />;
      }
      return null;
    }
    default: return null;
  }
}

/** Latest end date of a locked period, or null. Posting on or before it is blocked. */
export function lockedUpTo(b: CompanyBooks): string | null {
  return b.periods.filter((p) => p.lockedAt).map((p) => p.endDate).sort().at(-1) ?? null;
}
export function isLocked(b: CompanyBooks, date: string): boolean {
  return b.periods.some((p) => p.lockedAt && date >= p.startDate && date <= p.endDate);
}
