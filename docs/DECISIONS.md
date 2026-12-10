# Decisions and open questions

## Decided
- Prices, all before VAT (owner's decision of 2026-12-02, migration 0103): basic package SAR 6,000 once; each extra module SAR 2,000 once (not yearly); optional accounts clean-up and setup SAR 5,000 once; maintenance fee SAR 1,500 a year. Managed service SAR 2,500/month (what it includes is still open). The earlier setup fee of SAR 14,999 and subscription of SAR 1,200/year no longer apply.
- Plans: Pilot (discounted setup for first 3-5 clients, in return for feedback) and Standard (full price). Managed service is a separate option on either.
- Teal and white palette, left sidebar, top bar with search and EN | AR, light and dark mode.
- Admin is a separate console. Clients page = total, search, add client. Add client = separate page with full registration details.
- Build order: foundation, sales/purchases/bank, reports and review, ZATCA, portal/calendar, HRM/CRM/restaurant, pilot.

- Stock is valued at weighted average cost (PRODUCT_SPEC). Goods move in with a goods received note (GRN) and out with a goods delivery note (GDN); a GRN credits 2050 Goods received not yet billed, which the supplier's bill clears.
- Depreciation is monthly straight line, counting the month the asset starts as a full month. Missed months are caught up in the next run.
- Bank statements are imported as CSV or Excel files. A file is matched to the client's bank account by the IBAN or account number in it; the column layout is detected or set once per account.

- Each client has an industry, chosen at registration. It sets the optional modules (Inventory, Restaurant, Assets, Projects, HRM, CRM); a restaurant gets Restaurant instead of Inventory. The Administrator can change them.
- Restaurant: materials (stock items), materials in (goods received), menu items with recipes (materials per portion), waste, and food sales. Each food sale issues a tax invoice, takes the recipe materials out of stock at average cost and records the payment, all at once. A sale that would take a material below zero is stopped; materials are received first.

- PDFs are A4 pages drawn by the browser and saved with its print window ("Save as PDF"), so Arabic is always shaped correctly. Sales documents are bilingual (English and Arabic). In Saudi Arabia an invoice is a "Tax invoice" when the buyer has a VAT number and a "Simplified tax invoice" otherwise, with the ZATCA phase 1 QR code (seller, VAT number, time, total, VAT). Phase 2 (XML, cryptographic stamp, clearance through Fatoora) comes with the ZATCA adapter.
- Reports export to PDF and to Excel (.xlsx), numbers as numbers.
- HRM is full payroll for Saudi Arabia: monthly payroll with GOSI, overtime, unpaid leave, absence and sick pay tiers by the labour laws, annual leave balances, loans and advances, a monthly end of service provision and final settlements, payslips, salary files (UAE WPS SIF; Saudi payroll file for Mudad or the bank) and HR documents with expiry dates. A month's pay is worked on a 30-day month. Oman (PASI) comes with Oman.
- To confirm before the first real payroll: GOSI and GPSSA rates and caps (src/books/payroll.ts), the WPS SIF layout with the client's bank or exchange house, and the Mudad payroll file layout.
- CRM is light and never posts to the books: leads, a deal pipeline by stage (chance 10/25/50/75%), activities and campaigns. A deal can create a Sales quotation; won and lost follow that quotation (invoiced = won, declined = lost). Sending messages from campaigns (email, SMS, WhatsApp) is not built; it needs a provider.
- Review layer: firm staff on a client (partner, reviewer, staff accountant) run the checks, raise queries, tick the checklist and explain findings; only partners and reviewers sign off. Everyone on the client sees Review and can answer queries (Review is not part of client roles). Sign-off needs the month ended, the checklist done and no open queries; it does not lock the period (locking stays a partner's separate step).
- Selling to companies directly: Nusuh Books (the platform owner) creates every customer, its first Administrator and every company, for accounting firms too. A firm's Administrator manages staff, client users, roles and access and can still edit its clients' details; a company's Administrator manages users, roles, access and activity only and sees only its own company. A company reviews its own books through client roles with review and sign-off rights. The owner can suspend a customer (nobody there can sign in; books kept).
- In reports, projects are kept apart from cost centres: P&L by cost centre shows branches and departments, with projects as one line pointing to the Projects report.

- Reports show account names, not account codes. The profit and loss reads: Sales, less Cost of sales = Gross profit, less Indirect expenses, add Indirect income = Net profit. Each income and expense account has its line (set automatically, changeable in Ledger > Chart of accounts).
- Client roles: the Administrator defines job titles for client users in Roles and permissions, each with None, View or View and enter per module, and whether it may approve expense claims. Every role is editable: Client accountant (everything) and Client management (view everything) are created for each firm as ordinary roles, and every client user has a role. Firm staff keep their fixed roles. A role in use cannot be archived.
- Reports added: owner summary with ratios (gross and net margin, current and quick ratio, debtor and creditor days, working capital), balance sheet (non-current and current assets and liabilities; this year's profit shown in equity until the year is closed), cash flow by the direct method (bank movements grouped as operating, investing and financing by the other side of each entry), P&L comparisons and monthly columns, and the VAT return worksheet laid out by the return boxes from the books. The worksheet is for checking before filing; box layout to be confirmed with ZATCA and the FTA. Every account in a report opens its ledger.
- Client portal: requests, documents both ways and monthly reports between the firm and its client, inside the same login (no separate portal site). Portal and Calendar are open to everyone on the client, like Review; client roles do not switch them off. A view-only client user can still send documents. Not shown to a company that keeps its own books. Nothing in the portal posts to the books; sending email notices waits for an email provider.
- Compliance calendar: deadlines are worked out from the company's country, VAT status and registration date, financial year end, CR expiry, modules and calendar settings, never typed in; only "done" (with the filing reference) and the client's own deadlines are stored. Rules used: Saudi VAT by the end of the month after the period, zakat 120 days after the year end, GOSI by the 15th; UAE VAT by the 28th day of the month after the period, corporate tax 9 months after the year end, GPSSA by the 10th, WPS salaries by the 15th; Oman VAT within 30 days.
- E-invoicing (step 4) is one adapter per country on the same invoice data (src/einvoice). Saudi Arabia: ZATCA phase 2 built to the published XML Implementation and Security Features standards as the Fatoora SDK applies them (UBL 2.1, invoice hash over C14N 1.1 without the signature and QR, ECDSA secp256k1, XAdES signed properties, QR tags 1-9, ICV and PIH chain, API version 2). One device (EGS unit) per company; its key is encrypted with ENCRYPTION_KEY; the chain is enforced in the database. Every invoice and credit note is e-invoiced from the moment a device is connected; a tax invoice to a Saudi business is refused without the buyer's national address. UAE: Peppol PINT AE XML for B2B and B2G (buyer with a TRN), handed to the accredited service provider; B2C is outside UAE e-invoicing for now.
- Debit notes are not part of the books yet; the ZATCA compliance checks use debit-note samples only.
- Approvals (step 5) cover supplier bills, supplier payments and customer credit notes, each from an amount set per client by an approver; expenses are recorded after the money is spent and stay outside (employee claims keep their own approval). Single level: one approver, never the sender. What would stop issuing (missing cost centre, locked period) is checked when it is sent, so nothing is approved that cannot be issued.
- The cash flow forecast is worked out from the books each time (nothing stored but people's own items and the minimum cash). Payroll repeats last month's net pay; social insurance repeats last month's contributions on the calendar's due date; VAT due is the VAT payable of each return period so far.
- Bulk import goes through the same services as typing (rules, audit, separation). Customers, suppliers, items and accounts: new rows are added, existing ones (same name or VAT number, code, account code) are left as they are, rows with problems are left out with the reason. Opening balances: all or nothing, one entry. Files are read in the browser; only the rows are sent.
- What is still to build is kept in docs/PENDING.md, by priority.
- Hotels: VAT on advances, deposits and cancellations (the client's accountant, 2026-11-15).
  - Advance payment: 15% output VAT in the VAT period the money is received, even when the stay is in a later period; an advance tax invoice (ZATCA 386) on receipt. The net is a liability (2160 Customer advances) and becomes room revenue when the stay is provided, without counting its VAT again. The final invoice deducting the advance does this.
  - Refundable security deposit: a liability (2150), no VAT on receipt or refund. If part is kept, the VAT follows what it is: payment for a service (15%, including when applied to accommodation charges) or genuine compensation (outside VAT); this follows the hotel's booking terms.
  - Cancellation: the hotel's policy is to keep 50% of the booking amount, with the terms disclosed to the guest before payment. The refunded part is a credit note on the advance invoice; the part kept is a fee with 15% VAT where it is payment for the booking.
  - Early checkout: the unused part of the advance follows the booking terms, for example keep 50% of the unused night and refund the rest by a credit note on the advance. A balance the guest keeps for a later stay stays a liability until used; it never becomes income after a set time.
  - Any later increase, reduction or refund of the price is documented by an invoice or credit note and goes on the VAT return accordingly.
  - Operating procedure: payment is collected before the guest enters the room, with an advance invoice, so a stay across a month end is taxed in the period of payment.
  - Extras (restaurant, laundry, spa, waterpark, banquets and events, other guest services) go to their own income accounts and cost centres, not room revenue; each is invoiced when supplied.
  - Saudi hotel invoices carry no charge besides VAT (no municipality fee).

## Open
- Hotels, from the accountant's answers: the exact boxes of the Saudi VAT return for an advance (sales in the month received, a reduction in the month it is used); the tax date for a stay across a month end that is not paid in full in advance (unpaid or part paid); whether a cancellation fee always carries 15% VAT under the 50% policy.
- Restaurant POS integration (importing sales from the restaurant's own POS instead of entering them in Nusuh Books): which POS systems.
- Direct bank feeds (transactions sent by the bank, no files): needs an open banking provider licensed by SAMA (Saudi) or under the UAE Central Bank open finance framework. Which provider, and the cost.
- Selling a fixed asset with VAT: today the disposal records proceeds before VAT; how the VAT on the sale is invoiced is to be agreed with the reviewer.
- What the SAR 2,500 managed fee includes; pilot discount amount.
- How clients use cost centres (branch, department, project).
- Which POS systems restaurant clients use.
- Developer to hire; hosting region (check Saudi and UAE data protection rules, take legal advice).
- Before the first real client on ZATCA: run the onboarding against the ZATCA sandbox and simulation from the server (this build was tested offline: the sandbox was not reachable from the build environment), and confirm with ZATCA: VAT per category is the sum of the line VAT (the books' rounding) rather than recalculated on the total; one exemption reason per company for zero-rated and exempt lines (ZATCA may need it per line); the Fatoora SDK's validator on our XML.
- Confirm the calendar's deadline rules with ZATCA, the FTA, GOSI, GPSSA and MOHRE (src/books/compliance.ts), and whether Saudi Mudad/WPS salary deadlines should be added.
- Email or SMS reminders for deadlines, portal requests and approvals: needs a sending provider.
- Approvals: whether some clients need two levels (for example a second approver above a higher amount).

## Users, access and client registration (moved from CLAUDE.md)

### Users and access (decided)
- Customers (tenants): accounting firms (keep books for clients) and companies that run their own books. The platform owner (the seller of Nusuh Books, owner console) creates every customer, its first Administrator and every company; it opens a customer's Administrator console to do so and never sees books.
- Five kinds of people: platform owner; Administrator (one customer's admin console only, never sees books); firm staff (Firm partner, Reviewer, Staff accountant; see only clients assigned to them; firms only); client users (each with a client role; see only their own company).
- A company customer's Administrator manages its users, roles, access and activity only; company details are kept by the owner. Its finance team reviews and signs off through roles with review and sign-off rights.
- No client or role switcher inside the app. Login decides everything.
- Roles: partner/staff accountant/client accountant can post; reviewer reviews and signs off; only partner locks periods; only the platform owner adds companies; the Administrator adds staff (firms) and users.
- Client roles: the Administrator defines job titles for client users (Admin > Roles and permissions) with None/View/View and enter per module and an "approve claims" right. Every role is editable: Client accountant and Client management are created for each firm as ordinary roles, and every client user has a role. Checked in the API per module; the database still blocks writes for view-only roles.
- Client data must never mix: every row carries company_id, every query is scoped by the user's assigned companies, enforced in the database (row-level security) and tested.

### Client registration (decided)
Required: company name, country, industry, CR number, legal form, VAT status, address, city, financial year end, first client user (name, email).
The industry sets the optional modules (Inventory, Restaurant, Assets, Projects, HRM, CRM; a restaurant gets Restaurant instead of Inventory); the Administrator can change them.
VAT number required only if VAT registered; "VAT unregistered" means VAT rate 0%.
Optional: Arabic name, trade name, CR expiry, VAT registration date, phone, email, website, logo, compliance notes, staff assignment.
Validation: SA CR 10 digits; SA VAT 15 digits starting and ending with 3; CR and VAT numbers unique across clients.
Entry settings per client: invoice prefix, payment terms, period lock date.


- **Saudi Arabia only (owner, 2026-12-03).** The UAE and Oman are removed from the product; earlier UAE/Oman notes above are history. Reversing it means a new migration and new adapters.
- **Any country, Saudi rules only for Saudi companies (owner, 2026-12-10, reverses the line above).** A company can be in any country, with its own currency, timezone and one standard tax rate; customers and suppliers can be from any country. For a company outside Saudi Arabia everything Saudi is off (ZATCA e-invoicing, the Saudi VAT return, Zakat, GOSI and Saudi payroll), tax is entered by hand, and everything else is kept simple. Self sign-up stays Saudi only for now. Built in steps M1 to M5 (see ADVISOR_BRIEF).
- **The stamp is never printed on tax documents (owner, 2026-12-10).** Tax and simplified invoices, credit notes and debit notes never carry the company stamp; it prints only on quotations, purchase orders, payment receipts and statements (migration 0156).
- **Vacation approval is never mandatory (owner, 2026-12-10).** When a company has set no approval steps under Approvals > Rules, a vacation is recorded straight away; with steps set it waits for them.
- **Operations can record vehicle costs (owner, 2026-12-10).** Whoever can edit Logistics records a cost and sees the total of each cost they enter; no other figure and no combined total is shown where amounts are hidden.
- **Reuse, never rebuild (owner, 2026-12-10).** A feature that already exists is connected, not built again: driver pay stays in payroll (a driver links to an employee), supplier costs use purchase bills, customer billing uses the invoice screens.
- **"Stage 2 approved" (owner, 2026-12-10)** was written for running the ZATCA test. A device is onboarded in simulation or production by the owner entering the code from the Fatoora portal in Sales > E-invoicing.
