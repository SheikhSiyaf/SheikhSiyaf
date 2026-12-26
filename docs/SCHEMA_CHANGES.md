# Schema changes from the starter-kit draft

`db/schema.sql` was the untested draft. The live schema is `db/migrations/0001_foundation.sql`.
Every change below is covered by a test in `test/`.

## Users, roles and access
| Change | Why |
|---|---|
| `user_role` gains `staff_accountant` | CLAUDE.md names three firm roles (partner, reviewer, staff accountant). The draft had only two. |
| New `user_kind` (`admin`, `firm_staff`, `client`) on `users` | The Administrator is a separate kind of user, not a role on a company. Admins have no memberships, so they never see books. |
| `users.full_name` added; `password_hash` nullable | Registration needs the first client user's name and email. The password is set when they accept the invite. |
| Email uniqueness is case-insensitive (`lower(email)`) | `Ali@x.com` and `ali@x.com` are the same login. |
| `memberships.company_id` is now NOT NULL, primary key `(user_id, company_id)` | The draft used `company_id NULL = all firm companies`. CLAUDE.md says firm staff see **only assigned** clients, so every assignment is an explicit row. |
| Trigger `check_membership` | Role must match the kind of user. A client user belongs to exactly one company. User and company must be in the same firm. |
| RLS identity: the app sets only `app.user_id` | The draft had the app pass `app.company_ids`, so the app decided what each user could see. Now the database works out companies and roles from `memberships`, which enforces separation in the database as CLAUDE.md requires. |
| `auth_user_by_email()` | Login lookup that runs before the user is known, without opening up the `users` table. |

## Row-level security
- RLS is on for **every** table: `firms`, `companies`, `users`, `memberships`, `accounts`, `cost_centres`, `periods`, `journal_entries`, `journal_lines` (through its entry), `audit_log`.
- Separate read and write policies. Posting is limited to partner, staff accountant and client accountant. Only the partner can update `periods`, which is how periods are locked and unlocked. Only the Administrator can insert companies, users and memberships.
- The app connects as `nusuh_app`. That role is not a superuser, owns no tables and cannot bypass RLS (tested). It has no UPDATE or DELETE on the ledger and no write access at all to the audit log.

## Ledger
| Change | Why |
|---|---|
| Balance check also fires on the entry itself | The draft checked only when a line was inserted, so an entry with **zero** lines could be committed. |
| `CHECK (debit > 0 OR credit > 0)` | Lines with no amount are rejected. |
| `journal_entries.created_xact` and the `before_line_insert` trigger | Lines can be added only in the transaction that posted the entry. Without this, someone could add a balanced pair of lines to an old entry, which is an edit and breaks rule 2. |
| Lines must use accounts and cost centres from the entry's own company | Stops data from two companies being mixed in one entry. |
| `created_by` and `created_at` are set by the database | The app cannot post an entry in someone else's name. |
| Triggers block TRUNCATE on entries, lines and the audit log | The draft blocked only UPDATE and DELETE. |
| `reverse_entry()` | Rule-checked reversal: it swaps debits and credits, rejects a second reversal and rejects reversing a reversal. The period lock still applies to the reversal's date. |
| `trial_balance()`, `profit_and_loss()`, `profit_and_loss_by_cost_centre()` | These are needed to test the trial balance and cost centre rules. They run with the caller's rights, so RLS still applies. |
| Triggers yield to RLS for callers who have no access | Otherwise a trigger error message could show that another company's entry or period lock exists. |

## Periods
- Periods cannot overlap within a company (exclusion constraint, which needs `btree_gist`).
- Period dates cannot change after creation, and periods cannot be deleted. Only `locked_at` changes.
- Only the partner can create a period that is already locked.

## Audit log
- One generic `audit_row()` trigger on every business table. It records the user, the company, the action and the before/after rows.
- Actions are `insert`, `update`, `delete`, `reverse`, `lock` and `unlock`.
- Password hashes and two-factor secrets are stripped before logging.

## Companies (client registration, as decided in CLAUDE.md)
- Adds the required, optional and entry-settings fields from CLAUDE.md.
- Database checks: SA CR is 10 digits. SA VAT is 15 digits starting and ending with 3. UAE TRN is 15 digits. CR and VAT numbers are unique across clients. A VAT number is required only if the company is VAT registered. "Unregistered" forces a 0% rate. Currency must match the country.
- A deferred trigger means a company cannot be committed without its first client user.

## Not changed, but needs a decision
- **Oman currency (OMR) has 3 decimals (baisa).** Rule 7 fixes money at `NUMERIC(18,2)`, which cannot hold OMR amounts exactly. This must be decided before Oman: either NUMERIC(18,3) everywhere, or a per-currency scale.
- **VAT rounding** is per line, rounded half away from zero to 2 decimals (`src/vat/vat.ts`). This is a placeholder until the rule is agreed with ZATCA/FTA.
- CR uniqueness is global across all countries, as CLAUDE.md states. If a Saudi CR and a UAE trade licence number could ever be the same, change it to unique per country.

## 0002_staff_role.sql
| Change | Why |
|---|---|
| `users.staff_role` (required for firm staff, empty for everyone else) | A staff member is a Firm partner, Reviewer or Staff accountant for every client they handle. The Administrator then only ticks which clients each person handles, as in the prototype. |
| `check_membership` also requires a staff member's role on a client to equal their `staff_role` | Stops one person being a partner on one client and a staff accountant on another by mistake. |

## 0003_company_setup.sql
| Change | Why |
|---|---|
| `setup_company_books(company, accounts, year)` | When a client is registered, it copies the chart of accounts template to the client, creates the "Head office" cost centre and creates 12 monthly periods. It runs with elevated rights because the Administrator has no posting role. It checks that the caller is the firm's Administrator and that the books are still empty. |

## 0004_admin_console.sql
| Change | Why |
|---|---|
| `users.status` and `companies.status` (`active` or `suspended`) | Suspend instead of delete, so the audit trail stays whole. |
| `app_company_ids()`, `app_has_role()` and `app_is_admin()` ignore suspended users and suspended clients | Suspension takes effect in the database itself: a suspended person sees nothing, and staff of a suspended client lose access straight away. The Administrator still lists suspended clients. |
| `auth_user_by_email()` also returns the status | Sign-in refuses suspended accounts with a clear message. |
| `users.invite_token_hash`, `invite_expires_at` and `password_set_at`, plus `invite_info()` and `accept_invite()` | One-time sign-in links that expire after 7 days. Only a SHA-256 hash of the token is stored; the link holds the token. The same link is used to reset a forgotten password. |
| `users.totp_enabled_at` and `set_own_totp()` | Each person turns on two-factor sign-in for themselves. The secret is encrypted by the app (AES-256-GCM) before it is stored. Only the Administrator can reset two-factor (for a lost phone). |
| `audit_row()` also strips `invite_token_hash`; new audit trigger on `firms` | Tokens never reach the log, and firm renames are recorded. |
| `firms_admin_update` policy and `UPDATE (name)` grant | The Administrator can rename the firm. |
| `admin_activity()` | Lets the Administrator read client, user, access and firm changes for their own firm. It never returns ledger rows. |

## 0005_sales_purchases.sql
| Change | Why |
|---|---|
| `accounts.is_bank`, plus template accounts `1010 Cash on hand` and `5400 Office and general expenses` (added to existing clients too) | Payments go in and out of bank or cash accounts only. Bills need a general expense account. |
| `contacts` (customers and suppliers, one table, either or both) | One record per business partner, with VAT and CR numbers and payment terms. Saudi and UAE VAT numbers are checked like company ones. |
| `documents` and `document_lines`, one layout for quotations, invoices, credit notes, bills and supplier credits | CLAUDE.md: the invoice layout is identical for every country; e-invoicing adapters read from it later. |
| Line checks: `net = round(qty x price, 2)` and `VAT = round(net x rate / 100, 2)`; standard-rated lines must use the company rate; totals must match the lines when a document leaves draft | The database guarantees the VAT maths, not just the screen. `round()` rounds half away from zero, the same as `src/vat/vat.ts`. |
| VAT treatment per line: standard, zero-rated, exempt, out of scope | VAT returns need zero-rated and exempt supplies kept apart. |
| Triggers: issued documents never change and can't be deleted; drafts can; an issued document must have a number and its own journal entry; quotation statuses only move forward | Rule 2 applied to documents. A quotation never posts. |
| `document_sequences` | Gap-free numbers per client and type. The counter rolls back with a failed issue, so no number is skipped. |
| Credit notes must point to an issued invoice (or bill) of the same contact, and can't exceed what is left on it | A credit note always corrects a specific invoice, and the VAT reverses exactly. |
| `payments` and `payment_allocations`; payments can't be edited or deleted, only voided with a reversal entry; allocations only at creation, only to issued invoices or bills of the same contact, never more than is due or than the payment | Rule 2 applied to payments, and payments can never over-settle. |
| `document_amount_due()` (caller's rights) | One definition of "amount due": total minus payments (not voided) minus issued credits. |
| Audit triggers and row-level security on all new tables; `audit_row()` records `issue`, `status` and `void` actions | Rules 5 and 6. |

## 0006_expense_type.sql and 0007_expenses.sql
| Change | Why |
|---|---|
| New document type `expense` (in its own migration) | PostgreSQL can only use a new enum value after the transaction that adds it has committed. |
| `documents.paid_from_account_id`, `payee`, `recurring_id`; `contact_id` optional for expenses only | An expense is paid at once from a bank or cash account: Dr expense lines, Dr input VAT, Cr bank/cash. The supplier is optional; a payee name can be used instead (taxi, petrol station). |
| Recording an expense needs a bank/cash account of the same company and either a supplier or a payee | The database refuses an expense that does not say where the money went or where it came from. |
| `documents.voided_at`, `void_entry_id`, status `voided` (expenses only) | A recorded expense never changes. A mistake is voided: the reversing entry is posted, and only the void fields change. |
| `recurring_expenses` (templates with frequency, next date, anchor day, end date and lines), with row-level security and audit | Rent, internet and subscriptions create **draft** expenses on their dates. Nothing posts automatically; a person checks and records each one. `anchor_day` keeps a 31st-of-the-month expense at month end every month. |

## 0008_claim_type.sql and 0009_employees_claims_projects.sql
| Change | Why |
|---|---|
| New document type `claim` (in its own migration) | PostgreSQL can only use a new enum value after the transaction that adds it has committed. |
| `contacts.is_employee`, `employee_no` (unique per client), `job_title`, `default_cost_centre_id`; an employee is never also a customer or supplier | Employees are paid back for what they spend. Keeping them apart from customers and suppliers keeps their ledger separate. |
| Template account `2200 Employee claims payable` (added to existing clients too) | An approved claim is owed to the employee until it is paid back: Dr expense, Dr input VAT, Cr 2200. Reimbursing is Dr 2200, Cr bank or cash. |
| Claim statuses `draft` → `submitted` → `issued` (approved and posted) or `rejected` → back to `draft`. The number is given on submit and kept. `submitted_by`, `submitted_at`, `decided_by`, `decided_at`, `rejection_reason` | Approval before posting. A submitted claim can't be changed, so the approver sees exactly what was asked for. |
| The person who submitted a claim cannot approve or reject it; rejecting needs a reason | Separation of duties, enforced in the database rather than only on screen. |
| Payments made can go to a supplier (settling bills) or an employee (settling approved claims); `document_amount_due()` covers claims | One payment screen for both; a claim can never be over-paid. |
| `cost_centres.status`, `budget`, `contact_id`, `start_date`, `end_date`, `description`; a project's customer must be a customer of the same client | Projects are cost centres of kind `project`, so every invoice, bill, expense and claim line can be tagged with one. Project income, costs, profit and budget used come straight from the ledger. |

## 0010_bank.sql
| Change | Why |
|---|---|
| `bank_accounts`: one row per bank or cash ledger account (kind, bank name, account number, IBAN, remembered statement layout, open or closed). Created automatically for every `is_bank` account; adding a bank account in the app creates its ledger account (1020-1099) | Clients add their own bank accounts. The IBAN or account number lets an imported statement find its account. |
| `iban_valid()` (ISO 13616 mod 97; Saudi 24 characters, UAE 23) as a check on `bank_accounts.iban`; IBAN and account number unique per client | A wrong IBAN is refused before it is saved. |
| `bank_imports` and `bank_statement_lines` (amount signed: money in positive). A line's date, text and amount never change; only its match does. `UNIQUE (bank_account_id, fingerprint)` | The bank's record is kept as it came. Importing an overlapping statement skips lines already there. |
| A statement line is matched to exactly one journal line on that bank's ledger account, for the same amount in the same direction (`journal_line_id UNIQUE`) | This is the reconciliation: every bank line is in the books once, and no book line is used twice. |
| `bank_rules` (text to look for, direction, account, VAT, cost centre) | "Rules that learn" (PRODUCT_SPEC). They are suggestions; a person confirms each line or books all suggestions with one click. |
| Audit triggers and row-level security on all four tables | Rules 5 and 6. |

## 0011_inventory.sql
| Change | Why |
|---|---|
| Accounts `1300 Inventory` and `2050 Goods received not yet billed` (added to existing clients); purchase lines may use 2050 | A GRN puts stock in the books before the supplier's bill arrives; the bill then clears 2050. |
| `items` with `qty_on_hand` and `value_on_hand` (never negative). Quantity and value change only inside the posting of a goods note (`pg_trigger_depth()`), never directly | Stock and its value always come from GRNs and GDNs, so the stock report and the books agree. |
| `stock_notes` (GRN / GDN, gap-free numbers GRN-0001 / GDN-0001) and `stock_note_lines` | Inbound and outbound goods, as asked. |
| Posting a GRN adds quantity x cost; posting a GDN removes stock at weighted average cost (`round(value x qty / on hand, 2)`, all of the value when all the stock goes), checked by the database line by line | PRODUCT_SPEC: average cost. The database recomputes the cost, so a wrong amount cannot be posted. |
| A posted note needs its own journal entry moving its value on 1300 (GRN: Dr 1300 / Cr 2050 or equity; GDN: Dr 5000 or another expense / Cr 1300); posted notes never change | Rule 2. Locked periods refuse the entry (rule 3). |

## 0012_fixed_assets.sql
| Change | Why |
|---|---|
| Accounts 1510 Vehicles, 1520 Furniture and fixtures, 1530 Computers and IT equipment, 1590 Accumulated depreciation, 4900 Gain or loss on sale of assets, 5050 Depreciation (added to existing clients) | The accounts the register posts to. |
| `fixed_assets` (cost, residual value, useful life in months, depreciation start month, depreciation before Nusuh Books, cost centre, status) | The register. Cost, life and accounts cannot change once depreciation is booked. |
| `depreciation_due()`: by the end of month n an asset has `round((cost - residual) x n / life, 2)`, all of it from the last month; a month books that target less what is already booked | Monthly straight-line depreciation (PRODUCT_SPEC). Missed months are caught up and the total never passes cost less residual. |
| `depreciation_runs` (one per company per month, in order, never for a future month) and `depreciation_lines` (amount recomputed by the database) with one journal entry per run: Dr depreciation (with cost centre) / Cr 1590 | Rules 1-3: balanced, never changed, refused in locked periods. |
| Disposal: depreciation must be up to date to the month before; one entry removes cost and accumulated depreciation, proceeds to bank, gain or loss to 4900; a disposed asset never changes | Selling or scrapping an asset leaves the books correct. |

## 0013_restaurant.sql
| Change | Why |
|---|---|
| `companies.industry` (trading, retail, restaurant, services, construction, manufacturing, other) and `companies.modules` (the optional modules turned on: Inventory, Restaurant, Assets, Projects, HRM, CRM) | Registration asks the industry, which sets the modules: a restaurant gets Restaurant instead of Inventory. The Administrator can change the modules. Existing clients keep every module they had. |
| `recipes` (menu items: selling price before VAT, VAT treatment, income account, category, on or off the menu) and `recipe_lines` (materials and quantity per portion) | The menu and its recipes, so each portion's food cost comes from the materials' average cost. |
| `restaurant_sales` linking the tax invoice, the goods delivery note for the materials used, and the payment; refused unless the client has the Restaurant module; never changed | Selling food issues the invoice, takes the materials out of stock (Dr 5000 / Cr 1300) and records the payment in one transaction: all three or none. |
| Audit triggers and row-level security on the three tables | Rules 5 and 6. |

## 0014_attachments_chart.sql
| Change | Why |
|---|---|
| `attachments` (file name, type, size, who and when; belongs to one document or one goods note) and `attachment_files` (the file itself, kept apart) | The supplier's invoice, receipts and delivery notes are kept with the bill, expense, claim or goods note and printed with its PDF. The audit log records each attachment but never copies the file. |
| PDF, PNG, JPG and WEBP only, up to 10 MB; the API checks the file really is one (first bytes) | Nothing else is stored under a PDF or picture name. |
| Attachments of an issued or posted document stay (can be added to, not removed); drafts can remove them | Rule 2 applied to supporting documents. |
| Ledger account codes: 4 digits starting with 1 (assets), 2 (liabilities), 3 (equity), 4 (income) or 5-9 (expenses); code and type fixed once the account has postings | Ledger > Chart of accounts lets clients add accounts; the reports stay consistent. |

## 0015_person_name.sql
| Change | Why |
|---|---|
| `person_name(user)`: a person's name, given only to themselves or to someone who shares a client company with them | Lists and PDFs show who submitted, decided or uploaded something (for example a client user's attachment seen by firm staff) without opening the whole users table to everyone. |

## 0016_pnl_roles.sql
| Change | Why |
|---|---|
| `accounts.pnl_group`: the line of the profit and loss an income or expense account sits on (Sales, Indirect income, Cost of sales, Indirect expenses). A trigger fills in the usual line (5000 is cost of sales; income codes from 4800 are indirect income) and resets a line that does not fit the type | The P&L is laid out the way accountants read it: Sales - Cost of sales = Gross profit - Indirect expenses + Indirect income = Net profit. Clients can move an account to another line in the chart of accounts. |
| `client_roles` (per firm: title in English and Arabic, description, access per module as none, view or edit, can approve claims, active or archived); audited, never deleted; only the Administrator adds or changes them | The Administrator defines job titles for client users (Cashier, Store keeper, ...) with their own access. |
| `memberships.client_role_id`; a trigger sets the membership's base role from the role (any "edit" = client accountant, otherwise client management) and keeps it in step when the role changes | The database still refuses every write from someone whose role only views. The API checks each module against the role. |
| `app_client_role(company)`; Administrator-only update of a client user's role; the activity page includes role changes | The books know the person's access; changes are audited and visible to the Administrator. |

## 0018_editable_client_roles.sql
| Change | Why |
|---|---|
| Each firm gets "Client accountant" (all modules: view and enter; approves claims) and "Client management" (all modules: view only) as ordinary rows in `client_roles`, also for new firms (trigger on `firms`) | The Administrator can change every role; there are no fixed roles any more. |
| Every client user's membership gets a role: existing ones and new ones added without a role get the firm's first active role with the same base | Access always comes from a role the Administrator can see and change. |

## 0017_hrm.sql
| Change | Why |
|---|---|
| Accounts 1150 Employee loans and advances, 2210 Salaries payable, 2220 Social insurance payable, 2230 End of service provision, 5210 Social insurance, 5220 End of service benefits (added to existing clients and the template) | Payroll, loans and end of service post to their own accounts. |
| `employee_profiles` (nationality, IDs, join date, contract, basic and allowances, IBAN, WPS IDs, GOSI/GPSSA, annual leave days, opening leave and end of service balances, leaving date and reason) and `company_hr_settings` (employer IDs for salary files) | HR details for payroll, leave and end of service. The join date is fixed once paid; pay and leaving date are fixed after the final settlement. |
| `hr_attendance` (days absent, overtime hours per person per month) and `leave_requests` (annual, sick, unpaid, other paid; requested, approved, rejected, cancelled; no overlaps) | What payroll deducts and pays. Months with posted payroll are fixed: their attendance and leave no longer change. |
| `employee_loans` with their own journal entry (Dr 1150, Cr bank); `loan_balance()` | Advances repaid from salary. A loan never changes. |
| `payroll_runs` and `payroll_lines` (each line must add up: gross = pay parts; net = gross less deductions); posting needs its own entry crediting 2210 with the net; paying needs its own entry clearing 2210 | Payroll as one journal entry per month; posted payroll is never changed or deleted (rule 2). |
| `eos_settlements` (end of service by reason, unused leave, loan recovered, total due) with its own entry crediting 2210 | The final settlement, once per person, never changed. |
| `employee_documents` with expiry dates; attachments can belong to one | Iqama, passports, contracts and insurance with scans. |
| Audit triggers and row-level security on every HRM table | Rules 5 and 6. |

## 0019_default_client_roles.sql
| Change | Why |
|---|---|
| `client_roles.default_for` marks each firm's starting Client accountant and Client management roles; a client user added without a role gets the marked role for their base | 0018 chose by creation time, which tied for roles made in the same transaction, so a new user could get a role such as "Cashier" by name order. The marked roles stay ordinary and editable. |

## 0020_crm.sql
| Change | Why |
|---|---|
| `crm_campaigns`, `crm_leads`, `crm_deals`, `crm_activities`, each with company_id, audit triggers and row-level security; only people who can post change them | Light CRM inside each client's books (PRODUCT_SPEC: "light CRM"), with the same separation and audit as everything else (rules 5 and 6). |
| Links (customer, lead, deal, campaign, quotation) must belong to the same company; owners must be members of it; `crm_people()` lists them for members only | No CRM record can point into another client's data. |
| Leads, deals and campaigns are never deleted (closed as lost, converted or done); activities can be removed | History of the pipeline is kept. |
| Trigger on `documents`: a deal follows its quotation (sent = proposal, accepted = negotiation, invoiced = won, declined = lost) | The pipeline stays in step with Sales without double entry. |

## 0021_review.sql
| Change | Why |
|---|---|
| `review_queries` and `review_messages` (thread per query; a client reply marks it answered, a firm reply reopens it; only the firm closes; messages never change) | Queries between reviewer and client accountant (PRODUCT_SPEC). |
| `review_checklist` (ticks per month and item, fixed once the month is signed off) and `review_explained` (a note that a check finding is fine) | Monthly checklist and the record of what the reviewer accepted. |
| `review_signoffs` (one standing sign-off per month; only partners and reviewers; the month must have ended and its queries be closed; never changed or deleted, only withdrawn with a reason); `reviewed_up_to()` | Period sign-off and the client's "reviewed by your accountant" status. |
| `review_roles()`, `signoff_roles()`, `review_from_firm()`; audit triggers and row-level security on every review table | Who may do what is enforced in the database; rules 5 and 6. |

## 0022_owner_kind.sql
| Change | Why |
|---|---|
| `user_kind` gets `owner` | The platform owner (seller of Nusuh Books). On its own so 0023 can use it. |

## 0023_tenants.sql
| Change | Why |
|---|---|
| `firms.kind` (platform, firm, company), `firms.status`, `firms.created_at`; one platform row holds the owner | Customers are accounting firms or companies that run their own books. |
| `app_is_owner()`, `app_acting_firm()`; `app_firm_id()` and `app_is_admin()` honour the owner's chosen customer (`app.acting_firm`), only for the owner | The owner works inside one customer's Administrator console at a time; everyone else stays in their own customer. |
| Companies are inserted by the owner only; a company customer's details are changed by the owner only | "Company creation will be in my hand only." |
| Trigger: owners only on the platform; no firm staff in a company customer | A company's people are company users with roles. |
| `owner_tenants()`, `owner_create_tenant()`, `owner_update_tenant()`; `auth_user_by_email` returns the customer's status | The owner console; suspended customers cannot sign in. |
| `client_roles.can_review`, `can_sign_off`; `app_can_review()`, `app_can_sign()` replace the firm-role checks in the review rules and policies; `app_client_role()` returns them | A company reviews and signs off its own months without an accounting firm. |

## 0024_calendar_portal.sql
| Change | Why |
|---|---|
| `calendar_roles()` (partner, reviewer, staff accountant, client accountant) | Who keeps the compliance calendar; view-only people read it. |
| `compliance_settings` (VAT monthly or quarterly and when quarters end; zakat, corporate tax, payroll and social insurance deadlines on or off) | The deadlines are worked out from the company and these settings (`src/books/compliance.ts`), so a change moves the dates at once. |
| `compliance_custom` (the client's own deadlines, once or repeating; archived, never deleted) | Licences, audits and anything the law tables do not cover. |
| `compliance_done` (key of a deadline, filing reference, who and when; removing it undoes "done") | Only what was done is stored; keys are checked against the company's own deadlines. |
| `portal_requests` (firm asks; answered when the client sends; only the firm closes; never deleted) | The firm asks the client for documents. |
| `portal_uploads` (client sends, with or without a request; the firm marks it dealt with; what the firm shares is marked as from the firm) and `attachments.portal_upload_id` | Documents go both ways without email. Files are attachments, added and removed only by the person who sent them, kept once the firm has dealt with them. |
| `portal_letters` (month, the firm's commentary and the figures as published; read once by the client; never changed or deleted) | The monthly report the client reads. |
| `before_attachment_change()` replaced: portal uploads; an HR document's attachment check no longer stops the later checks | Portal files follow the same rules as other attachments. |
| `portal_is_firm()`, `portal_my_clients()` | The firm's side of the portal, and what is waiting across its clients. |

## 0025_einvoicing.sql
| Change | Why |
|---|---|
| `einvoice_settings` (on or off; the seller's Saudi national address: street, 4-digit building number, district, 5-digit postal code; the exemption reason codes and texts for zero-rated, exempt and out-of-scope lines) | ZATCA needs the full national address and a reason (VATEX-SA-...) for every line without VAT. Turning it on for a Saudi company needs a connected device. |
| `contacts.building_number`, `district`, `postal_code` | The buyer's national address on standard (B2B) tax invoices. |
| `einvoice_devices` (ZATCA EGS units: environment, key encrypted by the application, CSR, compliance and production CSIDs, compliance check results, the chain counter ICV and last hash PIH; one active per company; never deleted, retired instead) | Onboarding with ZATCA, and the invoice hash chain each device keeps. |
| `einvoices` (per issued invoice or credit note: scheme `zatca` or `pint_ae`, standard or simplified, UUID, ICV, PIH, hash, XML, QR, status and ZATCA's answer; never deleted; only the answer changes; one per document unless rejected) | The record of what was sent to ZATCA (or prepared for the UAE service provider). A trigger takes the device's next counter and previous hash, so the chain cannot skip or repeat. |

## 0026_approvals_forecast.sql
| Change | Why |
|---|---|
| `app_can_approve()` (firm partner or reviewer, or a client role with "approve") | Who approves bills, supplier payments and credit notes, and sets the rules. |
| `approval_rules` (per company: bill, payment, credit note; amount from which approval is needed; on or off) | Spending controls beyond employee claims. |
| `approval_requests` (draft bill or credit note, or a supplier payment kept as data; pending, approved, rejected with a reason, withdrawn, done; never deleted while open; who sent, who decided) | The approval itself, with separation of duties (the sender never decides). |
| Triggers: a draft waiting for approval (or approved, not yet issued) is locked; issuing a bill or credit note at or above the rule's amount needs an approved request; issuing marks the request done | Approval cannot be skipped or changed after the fact, even outside the screens. |
| `payments.approval_request_id`; supplier payments at or above the rule's amount need an approved request for the same supplier and amount; recording it marks the request done | The same for money going out. |
| `forecast_items` (money in or out the books cannot know, once or repeating; archived, never deleted) and `forecast_settings` (minimum cash to keep) | The cash flow forecast. |

## 0027_warehouse_pos.sql
| Change | Why |
|---|---|
| `items.barcode` (unique per company; printable characters, no spaces; when empty a trigger makes one: 2 + 11 digits from `item_barcode_seq` + EAN-13 check digit; existing items were given one) and `ean13_check()` | Goods are scanned at the warehouse counter. Supplier codes (EAN-13, UPC or any code) are kept; goods without a code get one the client can print on labels. A mistyped retail code (wrong check digit) is refused by the service. |
| `client_roles.pos_mode`, returned by `app_client_role()` | Counter roles (store keeper, cashier): people with this role see only the counter screens. What they can do is still the role's modules, checked in the API and the database as before. |

## 0028_attendance_days.sql
| Change | Why |
|---|---|
| `hr_attendance_imports` (who imported which time-clock file for which month, how many people and days, how many kept) | A record of every file. |
| `hr_attendance_days` (one status per person per day: present, absent, leave, off; times in and out in minutes, minutes worked and overtime, the leave or correction behind it; never deleted) | Attendance comes from the time clock instead of being typed as monthly totals. |
| The monthly sheet `hr_attendance` follows the days (`attendance_month_totals`, `sync_attendance_month`); for a month with days, its absent days and overtime cannot be typed over | Payroll keeps reading the monthly sheet; the numbers come from the clock. |
| Days: an absence or a leave day changes only at trigger depth 2 or more (inside an approved correction or leave); a leave day needs approved leave covering it; months with posted payroll do not change | Overturning cannot be done by hand or by re-importing a file. |
| `hr_attendance_corrections` (absence into leave, absence excused, leave given back; days, reason; requested, approved, rejected with a reason, withdrawn; never deleted). Deciding needs `app_can_approve()` and someone other than the asker; only the asker withdraws. Approving applies it: leave is created approved, days become present, or the leave is cancelled and what is left of it is approved again | Any overturn of an absence or of approved leave goes through approval by someone else. |
| `leave_requests`: approved leave is no longer cancelled or rejected directly (only through a correction); approving leave over days the clock recorded absent needs someone else with the approve right; approved leave marks its recorded days as leave and gives them back when it ends | The same rule, whichever screen is used. |

## 0029_multi_currency.sql
| Change | Why |
|---|---|
| `accounts.currency` (empty = the company's) and `accounts.revalue`; only asset and liability accounts not used by the sales, purchases, inventory or payroll screens, never bank accounts yet; fixed once the account has postings | Deposits, loans and balances kept in another currency (IAS 21). |
| `journal_lines.fx_amount`, `fx_rate`; on a foreign account every line gives both and debit or credit = foreign amount x rate (rounded to 2 decimals); only revaluation entries post company-currency differences; `reverse_entry` copies them | The foreign balance and the company-currency balance always agree with the rates used. |
| `exchange_rates` (shared rates from the daily sync, written only with nobody signed in; a company's own rates, which win on the same day), `fx_rate_for()`, `store_shared_rates()`, `fx_sync_needs()` | Daily rates from a configurable provider, with the GCC central bank pegs always available. |
| `fx_revaluations` (one posted per company and month end, with the balances and rates used; reversible, latest first) and `fx_settings` (automatic month-end run, by the person who turned it on), `fx_auto_due()`, `fx_auto_note()` | The month-end restatement at the closing rate (IAS 21.23), to 4950 unrealised and 4951 realised exchange gains and losses. |

## 0030_year_end.sql
| Change | Why |
|---|---|
| `fiscal_years` (closed or reopened; the closing entry, the result, who and when, the reason for reopening; never deleted) | Year-end closing: income and expenses of the year to 3100 Retained earnings (per cost centre), every month locked. Partner only; years close in order and reopen latest first. |
| `year_is_closed()`; no posting into a closed year; no unlocking a month of a closed year | A closed year stays closed until it is reopened. |
| `profit_and_loss()` and `profit_and_loss_by_cost_centre()` leave out closing entries (`source_type = 'year_end_close'`) | The year's P&L still shows its result after the year is closed. |

## 0031_email.sql
| Change | Why |
|---|---|
| `email_outbox` (every email: who, to whom, subject, two-language body, attachments, status queued / sending / sent / failed, tries, provider id; never deleted; not mirrored into the audit log because bodies can hold one-time links, which are scrubbed once sent) | Sending email: invitations, password resets, documents to customers, approvals waiting. |
| `queue_email()` (company emails by people in the company; firm emails by its Administrator or the owner; the server for resets), `email_take()` / `email_done()` (the sender job, nobody signed in; retries at 1, 5, 30 minutes, then 2 hours, 6 tries), `email_retry()` | People queue; only the server sends. |
| `start_password_reset()` | Forgot password: a one-hour link by email for an active person with a password; the same answer either way. |
| `company_approvers()` | Telling approvers something waits, without opening the users table. |
| `document_links` (hash of a random token per link, expiry 180 days, revocable, last opened), `document_link_open()`, `document_public()` | A customer opens an emailed invoice, credit note or quotation without signing in (and, next, pays it). |

## 0032_accountant_tools.sql
| Change | Why |
|---|---|
| `recurring_invoices` (customer, lines, how often, next and end date, payment terms, draft / issue / issue and email; runs as the person who saved it) and `documents.recurring_invoice_id`; `recurring_invoices_due()`, `recurring_invoice_note()` for the hourly job | Rent, retainers and subscriptions invoiced on their dates. |
| `reminder_settings` (automatic or not, days after the due date, message, who turned it on) and `reminder_log` (each level once per invoice); `reminders_auto()` | Polite payment reminders by email. |
| `budgets` and `budget_lines` (per income or expense account, optional cost centre, month 1 to 12) | Budget against actual. |
| `notification_reads` (per person, own rows only) | The bell remembers what each person has seen; the notifications themselves are worked out live. |

## 0033_doc_types.sql
| Change | Why |
|---|---|
| `doc_type` gains `debit_note` and `purchase_order` (own file: a new enum value cannot be used in the same transaction) | The two new document kinds below. |

## 0034_debit_notes_purchase_orders.sql
| Change | Why |
|---|---|
| Debit notes: a sales document that must point to an issued invoice of the same customer, posts like an invoice, is allocated and paid like one, and goes to e-invoicing as a debit note (ZATCA type debit note, PINT AE 383) | Extra charges on an invoice already issued, as the tax authorities expect. |
| Purchase orders: a purchases document that never posts; states draft → sent → received → billed or cancelled; a bill may point to its purchase order | Orders to suppliers before the bill arrives, and the bill made from the order. |
| `doc_side()`, `contact_fits()`, `before_document_insert()`, `before_document_update()`, `document_amount_due()`, the e-invoice trigger and the `document_links` policy updated for the two kinds | Same rules for the new kinds. |

## 0035_billing.sql
| Change | Why |
|---|---|
| `billing_settings` (one row: seller name, VAT number and address, currency, VAT rate, days to pay) | What Nusuh Books prints on its own invoices. |
| `plans` (monthly and yearly price, companies and users included, price of each extra one a month, trial days, on sale or not; never deleted), seeded with Starter, Business, Firm and Firm Plus | What customers can buy. |
| `subscriptions` (one per customer: plan, monthly or yearly, trial, active, past due or cancelled, next bill date, discount, cancel at period end) | What each customer is on. |
| `billing_invoices` (number NB-year-0001, the customer's name, period, lines, subtotal, discount, VAT, total; only open → paid or void, never changed or deleted; one per customer and period unless voided) | Each customer's bills. |
| `billing_usage()`, `billing_quote()`, `billing_run()` (bills what is due, catches up missed periods, ends trials, applies cancellations, marks overdue customers past due), `billing_mark_paid()`, `billing_void()`, `billing_recipients()` | Owner or the server only; the customer's Administrator reads its own usage and quote. |
| Row-level security: the owner writes; an Administrator reads only its own subscription and invoices; plans and seller details readable when signed in. `email_outbox.kind` gains `billing`. | Customers never see each other's billing. |

## 0036_counter_links.sql
| Change | Why |
|---|---|
| `counter_links` (goods note, the invoice or bill made with it, the payment taken at the counter; written once, never changed or deleted; goods out only with the same customer's invoice, goods in only with the same supplier's bill) | The warehouse counter joined to sales and purchases, while posted notes and issued documents stay unchanged. |

## 0037_online_payments.sql
| Change | Why |
|---|---|
| `payment_settings` (per company: on or off, provider sandbox or Moyasar, publishable key, secret key encrypted by the server, the bank or cash account the money lands in, who turned it on) | Customers pay invoices online. |
| `online_payments` (each checkout from an invoice link: amount due then, provider reference, created, paid or failed, the payment recorded; never deleted) | One record per attempt, so a payment is recorded once and failures are visible. |
| `online_pay_start()` (public, from a link), `online_pay_checkout()`, `online_pay_get()`, `online_pay_failed()` (server only), `online_pay_done()` (in the transaction that records the payment) | The customer is never signed in; the server checks with the provider before recording. |
| `document_public()` also says whether the invoice can be paid online | The Pay online button on the invoice link. |

## 0038_bank_feeds.sql
| Change | Why |
|---|---|
| `bank_feeds` (bank account, provider sandbox / Lean / Tarabut, active, expired, disconnected or error, the bank's account id, consent end date, last sync and the day synced to, who connected it; one live feed per account; never deleted; a disconnected feed stays disconnected) and `bank_imports.feed_id` | Bank transactions come in without statement files, through the same import. |
| `bank_feeds_due()`, `bank_feed_note()` (the sync job, nobody signed in; each sync runs as the person who connected the feed) | Syncing every six hours. |

## 0039_signoff_locks_month.sql
| Change | Why |
|---|---|
| Signing off a month (insert into `review_signoffs`) locks every period overlapping the month, or creates the month's period locked; done by `lock_signed_off_month()` from an AFTER trigger, so a reviewer who cannot lock periods can still sign off | A signed-off month must not change. Before, it stayed open unless the partner also locked it. |
| `periods_signed_off` trigger: a period overlapping a month with a standing sign-off cannot be unlocked, by anyone (partner and owner role included) | The only way to reopen a reviewed month is to withdraw the sign-off with a reason, which is recorded. |
| Withdrawing a sign-off unlocks the month's periods, except those in a year closed by year-end closing and those another standing sign-off still covers | Withdrawing is how a reviewed month is corrected; year-end closing keeps its own lock. |
| `entries_signed_off` trigger: an entry (posting, reversal, imported entry) dated in a month with a standing sign-off is refused with "This period is locked. Choose a date in an open period." | Also covers days no period row covers. Same message, so the API maps it to `err.periodLocked`. |
| `signed_off_on()`, `period_signed_off()` | Used by the triggers and the period list (why a month cannot be unlocked). |
| Every month that already has a standing sign-off is locked by the migration | Old sign-offs follow the new rule. Entries posted after an old sign-off keep their "changed after sign-off" flag. |

## 0040_auth_throttle.sql
| Change | Why |
|---|---|
| `auth_attempts` (kind, key, time) and `auth_locks` (kind, key, until); the app role has no rights on them and row-level security is on with no policies, so only SECURITY DEFINER functions touch them | Sign-in throttling was in each server's memory: a restart forgot it and several servers each counted their own. |
| Kinds: `account` (normalised email: 5 failures in 15 minutes lock it for 15 minutes, even for the right password), `ip` (30 failures in 15 minutes from one address, across any accounts), `mfa` (user id: 5 wrong two-factor codes), `reset` (password reset requests per email), `pay` (Pay online per invoice link, keyed by the link's hash) | Unknown emails are counted exactly like known ones, so the answer does not reveal which emails have accounts. |
| `auth_throttle_blocked()`, `auth_throttle_fail()`, `auth_throttle_clear()` (a successful sign-in clears the account's count, never the address's), `auth_throttle_purge()` (hourly job: attempts older than 24 hours) | Shared counts that survive restarts. |
| An `audit_log` row (`table_name` auth_locks, `action` lockout, the key and the count; no password data) when an account or a two-factor step is locked | Lockouts are visible in the audit trail. |

## 0041_rentals.sql
| Change | Why |
|---|---|
| New optional module `Rentals` (allowed in `companies.modules`, on by default for construction); job titles may set access to it, existing roles get the same level they have for Sales; account 4100 Rental income for every company | Contracting and other companies rent out what they own (cranes, vehicles, scaffolding, generators, rooms) as income. |
| `rental_items` (code, name, category, plate or serial, units, rates by the hour, day, week and month, income account, optional fixed asset; never deleted, retired instead) | The equipment list. Units are 1 for a crane, the number owned for pooled items such as scaffolding frames. |
| `rental_contracts` (RNT-0001, customer, project or branch, site, customer's order number; open, closed or cancelled; never deleted) and `rental_lines` (item, units, basis, rate, out and return dates) | A trigger refuses a line that would put more units of an item out on any day than exist (no double booking). |
| `rental_usage` (hours per day, items rented by the hour only, on days the item was out; billed hours never change) | Crane timesheets. |
| `rental_bills` and `rental_bill_lines` (each line's billed period with the invoice it made; an exclusion constraint bills a period once; `ON DELETE CASCADE` from the draft invoice frees the period again) | Billing makes a draft invoice on the items' income accounts; issued invoices are never deleted, so billed periods stay billed. A billed line keeps its item, units, rate and start date; its return date cannot go before what is billed. A contract closes only when everything is back and billed; a billed contract is not cancelled. |

## 0042_support_chat.sql
| Change | Why |
|---|---|
| `support_threads` (customer, the company the person was in, who raised it, subject, category, open / answered / closed, last message, each side's last-seen time) and `support_messages` (author, from Nusuh Books or not, text up to 5,000 characters; never changed or deleted) | A customer's people raise issues with Nusuh Books and the owner answers, in one place, with unread counts on both sides. |
| Row-level security through `support_can_see()`: the person who raised it, their own customer's Administrators and the owner; no other customer and no other staff | Conversations stay between the customer and Nusuh Books. They carry only what people write: the owner still never sees books. |
| No INSERT or UPDATE rights for the app: `support_open()` (customers only, a company of their own), `support_post()` (sets "from Nusuh Books" only for the owner; the owner's message marks it answered, the customer's opens it again), `support_close()`, `support_seen()` | Nobody can write as Nusuh Books or change a status by hand. |
| `support_list()`, `support_messages_of()` (the owner's people are shown to customers as "Nusuh Books"), `support_opener()` (owner only, for the reply email) | Reading across customers for the owner without opening the users or firms tables. |

## 0043_einvoice_sender.sql
| Change | Why |
|---|---|
| `einvoices.next_attempt_at` and `last_attempt_at`; `before_einvoice_change()` lets only these and the authority's answer change (a new pending e-invoice is due at once) | The server sends simplified e-invoices by itself and retries after 2, 5, 10, 15, then every 30 minutes while ZATCA cannot be reached. The e-invoice itself still never changes. |
| `einvoice_send_leases` (one row per device, ends by itself after 5 minutes) with `einvoice_lease()` and `einvoice_release()`; RLS on, no policies | Only one sender works on a device at a time, so two servers or overlapping runs never send the same invoice twice. |
| `einvoices_to_send()` (devices with simplified e-invoices waiting, and who connected the device, for the server only) | The sender works as the person who connected the device, like the other jobs. |
| `einvoice_warnings` (e-invoice, stage: 12, 20, 24 hours, rejected, login refused) with `einvoice_warnings_due()`, `einvoice_warned()` and `einvoice_warning_recipients()` (the customer's Administrators and the company's people who can enter sales); RLS on, no policies | ZATCA allows 24 hours to report a simplified invoice; each warning goes once. Warning emails carry counts and invoice numbers only. |
| `admin_einvoices_unsent()` (Administrators only: invoice number, issue time, hours waiting, status, ZATCA's technical error, attempts, next attempt) | The Administrator sees what is not yet reported without seeing amounts, customers or invoice contents. |
| `job_runs` with `job_started()`, `job_finished()` and `job_status()`; RLS on, no policies | When each background job last ran and whether it succeeded, so monitoring can alert if one stops. |

## 0044_rooms.sql
| Change | Why |
|---|---|
| New optional module `Rooms` and industry `hospitality` (Rooms, Restaurant, Assets, HRM, CRM by default); job titles may set access to Rooms, existing roles get the level they have for Sales; account 4200 Room revenue for every company | Hotels and serviced apartments sell nights. Kept separate from core accounting: a booking makes no journal entry, only its invoice does. |
| `room_types` (code, name, capacity, nightly rate **with VAT**, income account; never deleted, retired instead), `rooms` (number, type, floor; in service, out of service or retired) and `room_rates` (seasons per room type that never overlap) | Hotels quote prices with VAT. The invoice works the price before VAT back from them per night (src/books/rooms.ts), so a bill can differ from the quoted price by a halala; the screen shows the difference. |
| `bookings` (BKG-0001; guest = a customer; room; arrival and departure, nights = departure - arrival; guests within the room's capacity; optional agreed rate; reserved → in house → departed, or cancelled / no-show; never deleted) with an exclusion constraint so a room is never booked twice on the same night (cancelled and no-show bookings free it) | Double bookings are refused by the database, not only by the screen. |
| `booking_bills` (the nights each bill covers, never overlapping for a booking, and its invoice; `ON DELETE CASCADE` from the draft invoice) and `booking_extras` (laundry, minibar ...: price with VAT, income account; carry the bill they went on, `ON DELETE SET NULL` frees them with the draft) | Each night and extra is billed once; a billed extra and a booking's billed nights, guest, arrival and agreed rate no longer change; a booking is checked out only when every night and extra is billed. |

## 0045_guest_deposits.sql
| Change | Why |
|---|---|
| Account 2150 Guest deposits held (liability) for every company | A refundable security deposit is money held for the guest, not payment for the stay: no VAT, no invoice. |
| `booking_deposits` (taken, returned or applied; amount; bank or cash account; method; for applied, the invoice and the receipt; its journal entry; never changed or deleted) and `booking_deposit_held()` | Taken: Dr bank / Cr 2150. Returned: Dr 2150 / Cr bank. Applied to the guest's invoice: Dr 2150 / Cr bank together with an ordinary receipt Dr bank / Cr Receivables allocated to the invoice, so the invoice shows as paid. A booking never returns or applies more than it holds; a deposit pays only an issued invoice of the same guest; deposits are taken before or during the stay. Keeping part for damage is an extra on the guest bill (income, with VAT) paid from the deposit. |

## 0046_advance_invoices.sql
| Change | Why |
|---|---|
| Account 2160 Customer advances (liability) for every company; `documents.is_advance` (invoices only); invoice lines may use 2160, and only an advance invoice is issued with it (one VAT rate) | An advance payment is a supply paid before it happens: its own tax invoice with VAT (ZATCA type 386), posted Dr Receivables / Cr 2160 (net) / Cr Output VAT. |
| `advance_deductions` (final invoice, advance invoice, net and VAT taken off; VAT = net x the advance's rate, BR-KSA-79; only on drafts, never changed after issue) and `advance_left()` | The final invoice shows the whole supply and its VAT, less the advance (ZATCA XML 1.2 section 9.5, BR-KSA-73 to 80). Only a fully paid advance of the same customer, without a credit note, is deducted, never beyond what is left of it. |
| Issuing a final invoice: its entry must clear the advances from 2160; the prepaid amount cannot exceed the invoice; an advance already deducted is not credited | The final invoice's entry also posts Dr 2160 (net) / Dr Output VAT (advance VAT) / Cr Receivables, so VAT is counted once. |
| `document_amount_due()` subtracts the advances deducted | The amount due is the gross less payments, credit notes and advances. |
| `booking_advances` (Rooms: advances taken for a booking) | Advances come off the guest bill automatically. |
| The VAT treatment of advances on the Saudi VAT return is to be confirmed by a qualified accountant before real use | The VAT return worksheet takes the advance's net and VAT off the final invoice's sales so it agrees with the books. |

## 0047_credit_unused_advance.sql
| Change | Why |
|---|---|
| `before_document_line_change()` and `before_document_advance()`: a credit note whose original is an advance invoice may use and be issued with 2160 Customer advances (other sales lines still need an income account; other documents still cannot post to 2160) | Found in the Rooms Deep Check: a cancelled booking's paid advance could not be refunded, because the credit note's 2160 lines were refused. Crediting the unused advance reverses 2160 and its VAT; an advance already deducted on a final invoice still cannot be credited (0046). |

## 0048_signoff_year_end_locks.sql
| Change | Why |
|---|---|
| `is_year_end_posting()`; `before_entry_insert()` and `before_entry_signed_off()` allow, in a locked or signed-off month, only the partner's closing entry of the year being closed and the reversal that reopens it; constraint trigger `entries_year_end_owned` refuses at commit any 'year_end_close' entry no closed year names | Year-end closing unlocked the year-end month to post the closing entry, which a standing sign-off refuses, so a year whose last month was signed off could not be closed or reopened. The month is no longer unlocked at all. |
| `periods.signoff_lock` (set only by the sign-off trigger; people may write only `locked_at`, by column grants); withdrawing a sign-off unlocks only periods with `signoff_lock`; a partner's lock or unlock clears it; closing a year clears it for the year's months | Withdrawing a sign-off unlocked every overlapping month, also months the partner had locked separately. Months locked before this migration count as the partner's. |

## 0049_support_owner_email.sql
| Change | Why |
|---|---|
| `support_open()` also queues a 'notice' email to every active owner account: the issue's subject and category and the number of conversations waiting, nothing else | The platform owner learns of new support issues without watching the console. No message text, names or accounting data leave in the email. |

## 0050_system_user_kind.sql
| Change | Why |
|---|---|
| `user_kind` gains 'system' | For the built-in automatic sender (0051); a new enum value needs its own transaction. |

## 0051_automatic_sender.sql
| Change | Why |
|---|---|
| One user "Nusuh Books automatic sender" (kind 'system', platform firm, never a password or two-factor secret, never a member of a company); `system_user_id()`, `app_system_company()`; `app_company_ids()` and `app_has_role()` let it act for the one company named for the transaction (`app.system_company`) and one job (`app.system_job`): 'einvoice' while the company is active with a connected or retired device, 'online_payment' while online payments are on | The ZATCA sender and the online-payment confirmation worked as the person who connected the device or switched payments on, and stopped when that person was suspended or left. |
| `before_system_write()` on the ledger, documents, contacts, accounts, periods, payments, e-invoicing, memberships, users, sign-offs and fiscal years: the automatic sender writes only ZATCA's answers ('einvoice') and customer receipts ('online_payment') | It can do nothing else, whatever code runs as it. Every write is audited under it; devices keep `created_by` and payment settings `enabled_by`. |
| `einvoices_to_send()` includes standard invoices and no longer depends on who connected the device; `online_pay_get()` runs as the automatic sender while payments are on | Standard invoices ZATCA could not clear at once are retried automatically (ZATCA Detailed Guidelines for E-Invoicing v2, May 2023, p.46). |
| `einvoice_warnings` stages c1, c4, c24; `einvoice_warnings_due()` returns `kind` and includes standard invoices pending for an hour | Administrators are warned when a standard invoice is not cleared after 1, 4 and 24 hours. |
| `document_public()`: `notCleared`, and the QR from ZATCA's cleared invoice when there is one | The customer's page says when an invoice is not cleared by ZATCA yet, and shows ZATCA's QR once it is cleared (it showed our own stamp's QR before). |

## 0052_automatic_jobs.sql
| Change | Why |
|---|---|
| `app_system_company()` and `before_system_write()` add the jobs 'recurring' (make and issue the due invoice, its entry and e-invoice), 'reminders' (email reminders), 'fx' (post the month-end revaluation, add the exchange gains and losses accounts if missing) and 'bank_feed' (import lines, book those a bank rule matches), each only while it is switched on for the company | Found in the batch 1 sweep: recurring invoices, automatic reminders and bank feed syncs stopped without a word when the person who set them up was suspended or left, and the automatic revaluation failed. |
| `recurring_invoices_due()`, `reminders_auto()`, `bank_feeds_due()` no longer require that person to be active, and return the automatic sender | Who set them up stays recorded (`created_by`, `enabled_by`). |

## 0053_session_versions_totp_steps.sql
| Change | Why |
|---|---|
| `users.session_version` (only goes up); `session_version_of()`, `session_ok()`, `end_own_sessions()`; trigger `users_session_guard` raises it when the password, the two-factor secret or the status changes | Every sign-in cookie carries the version: signing out, a new password (also by reset or invitation), a new or reset two-factor secret and a suspension end every older sign-in (security review) |
| `users.totp_last_step` (only goes up; cleared with a new secret); `totp_use()` | A two-factor code is accepted once, so a code seen by someone else cannot be used again |
| `entry_amount()` and `add_default_client_roles()` no longer executable by `nusuh_app` | Internal helpers used only by owner-rights triggers; the app never needs them with a person's input |

## 0054_einvoice_cert_renewal.sql
| Change | Why |
|---|---|
| `einvoice_devices.renewed_at`, `cert_warned_for` (people cannot set either); `before_einvoice_device_change()` lets the key and CSR change only together with a new certificate on an active device with no e-invoice waiting; company, environment and serial never change | Renewing ZATCA's certificate keeps the same device, invoice counter and last-invoice hash, so the chain is unbroken |
| `einvoice_cert_warnings_due()`, `einvoice_cert_warned()` (background job only) | Administrators are emailed once per certificate, 30 days before it ends |


## 0055_refunds.sql
| Change | Why |
|---|---|
| `payments.is_refund` (default false) | Money going back the other way: paid out to a customer, or received back from a supplier. Until now money could only move one way per side, so a credit note on an invoice the customer had already paid left the amount owed to them with no way out of the system |
| `document_amount_due()` counts allocations with a sign: an ordinary allocation reduces what is due, a refund allocation adds it back | Lets a refund settle the negative balance a credit note leaves. Every payment that existed before this migration has `is_refund = false`, so no existing figure changes; `test/refunds.test.ts` keeps that as a regression test |
| `before_payment_insert()` reverses which side of the contact is required when `is_refund` | A refund paid out needs a customer, a refund received needs a supplier |
| `before_allocation_insert()` matches the document to the refund's own side and caps the amount at what is owed back (a negative amount due) | A refund can only pay back money we are actually holding; refunding an invoice that is still unpaid, or refunding twice, is refused by the database |

## 0056_opening_documents.sql
| Change | Why |
|---|---|
| `documents.is_opening` (default false) | A client arriving from another system is owed money on PARTICULAR invoices and owes it on PARTICULAR bills. The import could only bring the whole receivable in as one total, so aged debtors, statements and payment matching were wrong from their first day |
| `before_document_line_change()` sends an opening document's line to 3000 Opening balances, and refuses any VAT on it | An opening invoice is not a new sale: the revenue and the VAT belong to the previous system and were declared there, so nothing may land in income, expense or VAT |
| `before_document_opening()`: only an invoice or a bill, exactly one line, no VAT, a number kept from the old system, and `is_opening` never changes | An ordinary document can never become an opening one, or the other way round, after the fact |
| `before_einvoice_opening()` on `einvoices`, named to run before the other checks | An opening invoice is never sent to ZATCA or PINT AE: it was invoiced and reported in the old system, and sending it again would report the same sale twice |

## 0057_cert_expiry_resign.sql
| Change | Why |
|---|---|
| `einvoices.resigned_at` | Signed again with a renewed certificate. The invoice itself is unchanged: same hash, same counter, same previous-invoice hash |
| `einvoice_device_locked_out(device)` | True when the waiting invoices cannot be sent with the device's current key: the certificate has run out, or ZATCA refuses the login (401/403) on every one of them |
| `before_einvoice_device_change()` allows renewal with invoices waiting when the device is locked out | 0054 refused renewal while invoices waited, which is right while the certificate works and a trap once it has expired: ZATCA then refuses the login, so those invoices can never be sent, and the certificate can never be renewed. A company could neither send nor renew and nothing could be invoiced again |
| `before_einvoice_change()` allows `xml` and `qr` to be redone on a still-waiting e-invoice, recording `resigned_at`, and nothing else to move | Re-signing with the new certificate. The invoice hash is taken over the invoice WITHOUT its signature and QR, so the hash, the counter and the previous-invoice hash all stay as they were and the chain is untouched; because the hash may not change, the invoice itself provably cannot be altered under cover of a re-sign. An invoice the authority has answered for is never re-signed |

## 0058_foreign_currency_documents.sql
| Change | Why |
|---|---|
| `documents.currency`, `fx_rate`, `fx_net_total`, `fx_vat_total`, `fx_gross_total` | An invoice or bill written in another currency. `net_total`, `vat_total` and `gross_total` stay in the COMPANY's currency, so the ledger, every report, the aged list, statements, the credit-note limit, approval thresholds and `document_amount_due()` all keep reading exactly what they read before. Empty columns mean a company-currency document, which is what every existing row is |
| `document_lines.fx_unit_price`, `fx_net_amount`, `fx_vat_amount` | The price and amounts as written. The rate is applied to the UNIT PRICE and the converted line then follows the ordinary arithmetic (net = quantity x price, VAT = net x rate), so a converted line satisfies the very same constraints as any other line and gross = net + VAT holds by construction. That is what stops a trial balance drifting |
| `payments.currency`, `fx_rate`, `fx_amount`; `payment_allocations.fx_amount` | What was written on the payment, against what actually reached the bank. `payments.amount` is always the company's currency |
| `document_fx_due(document)` | What is still owed in the currency the document is written in: the mirror of `document_amount_due` figure for figure, so the two close together. A document with no currency gives the same number as `document_amount_due` |
| `before_document_currency()`, named to run before the opening-balance guard | Folds the company's own currency away to empty, so there is only one way to say the same thing (as 0029 does for accounts). A credit note must be written in the same currency AT THE SAME RATE as the invoice it corrects, or the amount it credits in the books would not match the invoice, and the credit limit check would be comparing two different things |
| `before_document_line_change()` requires the written price on every line exactly when the document has a currency | There is no half-converted document |
| `before_payment_insert()` requires `amount = round(fx_amount x fx_rate, 2)` | What reached the bank must be what was written, at the rate given |
| `before_allocation_insert()` counts in the PAYMENT's currency and refuses a document in another one | A payment never spans two currencies: mixing them would convert one party's money twice and neither side would close cleanly |
| `before_advance_deduction()` refuses a deduction when either invoice has a currency; `doc_fx_not_advance`, `doc_fx_not_opening`, `doc_fx_type` | Deliberately out of scope rather than half-built: opening balances, expenses, employee claims and advance invoices stay in the company's own currency |

## 0059_vat_rounding_by_category.sql
| Change | Why |
|---|---|
| `line_vat_is_net_times_rate` replaced by `line_vat_near_its_own_share` (within one halala) | ZATCA's XML Implementation Standard v1.2 section 10: "VAT category tax amount shall be rounded on document level and NOT as a summation of rounded Invoice line VAT amounts." 0005 had written the forbidden rule into the table. A line now carries its SHARE of the category's VAT, so it can sit a halala from its own amount times the rate; more than that is still refused, so a line can never hold an arbitrary figure |
| `line_fx_vat_is_net_times_rate` replaced by `line_fx_vat_near_its_own_share` | The same, for the amounts as written on a document in another currency (0058) |
| `check_document_complete()` now requires each VAT category's tax amount to equal its taxable amount times its rate, rounded once, for the written amounts as well | This is ZATCA's BR-CO-17 enforced where it cannot be bypassed. An invoice that fails it is arithmetically wrong and ZATCA can refuse it: a two-line invoice of 3.10 each showed 6.20 taxable with 0.94 VAT, where 6.20 at 15% is 0.93 |
| No data is touched | The migration changes constraints and one function; it contains no INSERT, UPDATE or DELETE. Issued documents, their lines and their journal entries were already immutable, and an e-invoice keeps its own XML and hash. Seeding the demo books with the old code and the new gives byte-identical figures for all 78 issued documents, because the change only bites where line amounts round differently |

## 0060_close_public_api_grants.sql
| Change | Why |
|---|---|
| Where the roles `anon`, `authenticated` or `service_role` exist (Supabase), revokes all their privileges on every table, sequence and function in `public`, and removes them from the default privileges for objects made later | Supabase's own security guide says new objects in `public` go to those roles automatically. They are what anyone with the project's public key becomes, so every table without row-level security, and every helper function, would be reachable from outside the program. Measured on a simulated host before this: 1,638 objects exposed |
| On those hosts only: revokes `EXECUTE` on functions from `PUBLIC` (including as the default for new functions, which needs the global form of the command, not the per-schema one), grants it to `nusuh_app`, and makes that the default for new functions in `public` | Those roles are members of `PUBLIC`, so revoking from them alone would leave functions callable |
| Nothing at all on a server without those roles | An ordinary installation is left exactly as it was |
| No data and no table is touched | Only privileges change; row-level security is not touched or weakened |

## 0061_ownership.sql
| Change | Why |
|---|---|
| New tables `owners` (name, Arabic name, ID number, contact, active flag, and the owner's own capital account and current account, both equity), `ownership_holdings` (shares and percent per owner per effective date) and `owner_transactions` (contribution, drawing, profit_allocation, dividend_declared, dividend_paid; amount above 0; bank account; the journal entry it posted; a `reverses_id` for corrections) | Owners, partners and shareholders with shares and percentages that can change by date, and the money between them and the company. Capital in is Dr bank / Cr the owner's capital account. A drawing is Dr the owner's current account / Cr bank. A partners' profit split is Dr 3100 / Cr each partner's current account. A dividend declared is Dr 3100 / Cr 2170 Dividends payable, and paid is Dr 2170 / Cr bank. Everything posts through the ordinary ledger |
| `owner_transactions` can only be inserted: a trigger refuses any change or delete, and a reversal row must match the movement it reverses (same company, owner, kind and amount) and a movement can be reversed once (unique index on `reverses_id`) | Posted money is never edited; a correction is a reversal, as for journal entries |
| `owners` can be updated but never deleted (an owner who leaves is marked not active); an owner's accounts must be equity accounts of the same company and cannot be swapped | Keeps history and the books consistent |
| `ownership_holdings` rows can be replaced for a date; the holding's owner must belong to the same company | A change of ownership applies from its date; earlier dates keep their earlier percentages |
| Row-level security on all three tables (read for members of the company, write for the posting roles) and the audit trigger on all three | Strict separation between companies and a full audit trail, as everywhere else |
| `before_client_role_change()` and `add_default_client_roles()` now know the module key `Ownership`; existing job titles get it at the level they have for `Ledger` | Shares, capital, drawings and dividends are sensitive, so the Administrator can give or withhold them per job title |
| No chart rows are inserted | The owner accounts (32xx capital, 33xx current) and 2170 Dividends payable are created by the service when first needed, in the same way as 3100 at year end |

## 0062_department_roles.sql
| Change | Why |
|---|---|
| `before_client_role_change()` accepts the new role module key `OwnerReports` | Owner summary, profit and loss, balance sheet and cash flow are a module of their own, so a job title can be given or refused them separately from the other reports |
| Existing job titles get `OwnerReports` at the level they have for `Reports` | Nobody who could see these reports yesterday loses them without the Administrator choosing it |
| `add_default_client_roles()` now creates six titles: Client accountant (no longer includes ownership or the owner reports, for new customers), Client management, and the new Owner, Finance, Sales and Commercial; a title whose name the customer already has is not added again | Department users: Sales handles sales work only; Finance handles the money side of every department and may look at payroll, stock and projects; Commercial handles purchasing and stock; Owner sees everything including the owner reports and records ownership money. The Administrator can change or retire any of them |
| The four new titles are added to every existing customer | So they exist everywhere, not only for new customers |
| No table changes and no data is changed apart from the added job titles and the `OwnerReports` key | Job titles are data in `client_roles`; row-level security is not touched |

## 0063_owner_manages_users.sql
| Change | Why |
|---|---|
| New column `client_roles.can_manage_users` (default false); the `Owner` job title starts with it set | A company that runs its own books has no accounting firm and no separate Administrator: its Owner is one person who sees the books and manages the company's users and job titles, with one login |
| `app_is_admin()` is also true for an active client user of an active customer of kind `company` whose active job title has `can_manage_users` | Gives the Owner the same powers an Administrator has inside their own customer (users, job titles, memberships, the customer's billing view). It is bounded by `firm_id = app_firm_id()` everywhere it is used, and it is ignored for accounting firms, where the Administrator stays a separate person who can never be a books user (`check_membership` is unchanged) |
| `add_default_client_roles()` sets the right on the Owner title for new customers | So a new customer's Owner title works without setup |
| Adding a company is unchanged: only Nusuh Books adds companies, so the Owner cannot add one | Customers do not create their own companies; Nusuh Books creates and gives them |
| No data other than the flag on existing Owner titles is changed | The flag has no effect outside customers of kind `company` |

## 0064_demo_site.sql
| Change | Why |
|---|---|
| New tables `demo_marker` (which firm holds the demo companies) and `demo_entries` (the client types a visitor can enter, each with one demo user); row-level security on, no policies, no grants to `nusuh_app` | The demo site is a separate deployment with its own database of fictional companies. The app's own database role cannot read these tables at all |
| `demo_database_ok()`: true only when the marker exists AND no customer other than the platform and the demo firm exists | The demo site refuses to start, and every demo request is refused, against a database that holds a real customer. The objects exist in every database but do nothing outside a demo one |
| `demo_entries_list()` and `demo_entry_user(key)` (security definer, answer only when `demo_database_ok()`), executable by `nusuh_app` | The only way the demo site reads the list and finds the demo user for a client type |
| No existing table or policy is changed; nothing is inserted | Row-level security is not touched or weakened |

## 0065_company_admin_separate.sql
| Change | Why |
|---|---|
| `client_roles.can_manage_users` is set to false on every default Owner title, and its description no longer says it manages users | The Owner is not the Administrator: a company that runs its own books has a separate Administrator login (users, roles and permissions, raising issues) who never sees the books |
| `add_default_client_roles()` replaced: the Owner title is created without the right, with the new description; every other title is unchanged | New customers start the same way |
| The right itself (`can_manage_users`, `app_is_admin()`) is kept as an optional setting a job title can be given | Nothing built on it breaks; no table, column or policy is added, removed or loosened, so row-level security is untouched |

## 0066_remove_customer.sql
| Change | Why |
|---|---|
| `firms.removed_at` (nullable date-time) | A removed customer keeps all its books and audit history (posted entries and the audit log can never be deleted); this records when the platform owner removed it |
| `owner_tenants()` replaced: one more column, `removed_at`; same rows, same owner-only check, same grant | The owner's list can hide removed customers and offer Restore |
| `owner_update_tenant()` replaced: setting a customer active also clears `removed_at` | Suspend, reactivate and remove never disagree |
| New `owner_remove_tenant(id, removed)` (security definer, owner only, executable by `nusuh_app`, not by PUBLIC): removing sets the customer to suspended (nobody in it can sign in), stamps `removed_at` and cancels its subscription; restoring reactivates it | "Remove customer" without deleting any book, entry or log row. No table, policy or grant is loosened; row-level security is untouched |

## 0067_remove_user.sql
| Change | Why |
|---|---|
| `users.removed_at` (nullable date-time) | A removed person's row, name and history stay (posted entries and the audit log are never deleted); this records when they were removed so lists can hide them |
| New `admin_remove_user(user, removed)` (security definer; the Administrator of that customer, or the platform owner acting for it; executable by `nusuh_app`, not by PUBLIC): removing locks the person out (the same lock as suspending), clears any unused sign-in link and stamps `removed_at`; restoring lets them in again. It refuses removing yourself, the platform owner, another customer's people, and the last active Administrator; only Nusuh Books can remove an Administrator | "Delete user" without deleting a row anything refers to. No table, policy or grant is loosened; row-level security is untouched |

## 0068_pricing.sql
| Change | Why |
|---|---|
| `plans`: new `setup_price`, `implementation_price`, `extra_module_price` (all >= 0, default 0) and `annual` | The new pricing: a one-time software price, an optional one-time implementation price, a yearly membership, and a yearly price per additional module |
| `subscriptions`: new `implementation` (the customer chose the implementation service) and `setup_billed` (the one-time charges are on an invoice) | The one-time charges are billed once, on the first invoice, and the implementation is optional per customer |
| `billing_usage()` replaced with one more column, `modules` (optional modules switched on across the customer's active companies, each counted once); `billing_quote()` and `billing_run()` replaced: an annual plan bills software (first invoice), implementation (first invoice, if chosen), membership and additional modules; other plans bill exactly as before; `billing_run` marks the one-time charges billed | The invoice engine carries the new pricing. Same owner-only checks and grants; row-level security untouched |
| New plan "Nusuh Books" (software 9,000, implementation 5,000, membership 1,500 a year, 500 per additional module); the four older plans are set off sale, not deleted | The new pricing replaces the monthly plans for every kind of customer, and existing subscriptions and invoices stay readable |

## 0069_owner_email_settings.sql
| Change | Why |
|---|---|
| `users.backup_email` and `users.backup_email_verified_at` (nullable; only a user of kind `owner` may have a backup email) | The platform owner's optional backup email. It counts (gets security alerts, receives test emails) only after its own confirmation link was used. |
| New table `email_change_requests` (user, purpose `main` or `backup`, new address, link hash, expiry one hour, used at; row-level security on, no policy and no grant; rows are never deleted) | A change of sign-in email happens only through a link sent to the NEW address. Only the hash of the link is kept. |
| New table `email_tests` (batch, user, queued email, address; row-level security on, no policy and no grant; never deleted) | Which test emails the owner pressed and which queued email each became, to limit presses and to show what became of them. |
| New functions `own_email_settings()`, `own_pending_email_changes()`, `email_change_request()`, `email_change_info()`, `email_change_confirm()`, `owner_queue_test_emails()`, `owner_email_tests()` (security definer; executable by `nusuh_app`, not by PUBLIC) | The only way to read or write the two tables. Asking needs a signed-in person; an address another account uses is refused with the same words as any other refusal; at most 6 requests a day. Confirming needs no sign-in (the link is the proof), changes `users.email` (or sets the backup email), raises `session_version` so every older sign-in ends, and is written to the audit log as that person. The owner's test goes only to the owner's own sign-in email and confirmed backup, once per 20 seconds and at most 5 presses a day. |
| `email_done()` replaced: links of the form `/confirm-email/<token>` are scrubbed from the stored email once it is sent, like invitation links | A used or expired link in an old email is harmless, but there is no reason to keep it. |

## 0070_trial_lifecycle.sql
| Change | Why |
|---|---|
| `subscriptions.status` also allows `trial_ended` (locked, waiting to buy). `cancelled` now also means closed after an unpaid trial | The trial lifecycle: trial, trial_ended, cancelled, and active when the customer buys. |
| New columns on `subscriptions`: `trial_started_at`, `trial_ends_at` (23:59:59.999 Riyadh time on the last day), `grace_ends_at`, `converted_at`, `cancelled_at` (all nullable). Existing trials are filled in from their old dates in Riyadh time. A check requires the two trial dates while the status is `trial` or `trial_ended` | The dates the lock, the daily job, the e-mails and the deletion schedule work from. |
| New table `subscription_events` (customer, kind, from and to status, reason, who, when it took effect, details). Row-level security: only the platform owner can read it; the app can only read; rows are written by the functions below; rows can never be changed or deleted | Who changed what in a customer's trial, why and when (required for every change the owner makes by hand). |
| New functions `my_access_state()` and `access_state_for_user(uuid)` (security definer; read the signed-in person's own customer's trial dates; nothing for the platform owner) | The API decides from these and the clock whether a request is let in; sign-in uses the second one. |
| New functions `trial_begin()`, `trial_extend()`, `trial_convert()`, `trial_cancel()` (owner, or the server for `trial_begin`), and `lifecycle_advance()` (the hourly job; the owner or the server) | Starting, extending, converting and closing a trial, and moving unpaid trials on. The schedule numbers (15, 30, 60, 90 days) are not in the database: they live once in `src/books/trialRules.ts` and arrive as parameters. |
| `billing_run()` replaced: it skips `trial` and `trial_ended` subscriptions and no longer turns a trial into `active` by itself; a cancellation at the end of a period records `cancelled_at` | An unpaid trial must lock, not become a paying customer. Before this, a trial that ended was billed and set to active automatically. |
| Nothing about row-level security on existing tables changed | Locking is decided in the API (from the clock) before a request reaches the data, so every existing rule still applies unchanged. |

## 0071_website_connection.sql
| Change | Why |
|---|---|
| New table `website_settings` (one row): which plan the website sells, the English and Arabic names of its four price lines, the testimonial limit (5 to 10, default 8). A database check refuses a lower limit than the number of testimonials saved | Payment settings and the testimonial limit in the owner console. |
| The website's prices are the plan's own prices in `plans`: implementation = `setup_price`, accounts clean-up = `implementation_price`, annual fee = `yearly_price`, extra module = `extra_module_price` | One source: the website and the billing run cannot disagree. |
| `plans` gets a check that no price is above 1,000,000 | The owner types prices by hand. |
| New table `website_testimonials` (name, job title, company, quote up to 300 letters, optional Arabic versions, the customer's permission (required), a note on where it is kept, shown or hidden, order). A database trigger refuses one more than the limit (the settings row is locked first, so two adds at once cannot both slip in) | Testimonials the owner writes; real quotes only, each with permission. |
| New table `plan_price_changes` (plan, who, why, what changed before and after, how many paying customers were affected, when). Never changed or deleted | Every price or name change needs a reason and is kept. |
| Row-level security on the three tables: only the platform owner reads or writes; audit triggers on `website_settings` and `website_testimonials` | Same rules as the rest of the owner console. |
| New function `public_site_data()` (security definer, read-only, executable by `nusuh_app`, not by PUBLIC): prices, names, and the visible testimonials in order | The one public answer the website asks for. It contains nothing private. |

## 0072_trial_emails.sql
| Change | Why |
|---|---|
| `email_outbox.kind` also allows `trial` | The trial reminder e-mails go through the ordinary outbox and sender. |
| New table `trial_email_log` (customer, reminder, the address, the queued e-mail and its copy to hello@; one row per customer and reminder, enforced unique). Only the platform owner can read it; a row can never be changed (except filling in the queued e-mail ids once) or deleted | A reminder goes out once only, however often the job runs or if two jobs overlap, and the owner can see what became of each. |
| New functions `trial_mail_targets()`, `trial_email_claim()`, `trial_email_attach()` (server only; the first also the owner) and `owner_trial_emails()` (owner only), executable by `nusuh_app`, not by PUBLIC | The daily job claims a reminder and queues it in one step: if queuing fails the claim is undone and tried again next run. |
| Nothing about existing tables' row-level security changed | |

## 0073_trial_screens.sql
| Change | Why |
|---|---|
| New function `my_trial_modules()` (security definer, read-only, executable by `nusuh_app`, not by PUBLIC): the optional modules switched on in the signed-in person's own customer; nothing for the platform owner or when nobody is signed in | The "your trial has ended" screen says plainly which optional modules stay on only if bought. It reveals module names only, nothing about anyone's books. |

## 0074_trial_orders.sql
| Change | Why |
|---|---|
| `billing_settings` gets `bank_account_name`, `bank_name`, `bank_iban`, `bank_swift` (IBAN and SWIFT checked by pattern; all four or none, enforced by the service) | The owner's bank account, shown to a customer that buys inside the software (Owner > Settings > Payment settings). |
| New table `user_last_login` and function `record_login(uuid)` (only the server, nobody signed in, can call it) | The owner's Trials view shows when somebody last signed in; kept apart from the user row so sign-ins do not fill the audit log. |
| `subscription_events.kind` also allows `reminder_resent` | The owner can send a reminder again, with a reason, and it is recorded. |
| New table `trial_orders` (customer, optional modules chosen, clean-up yes/no, the lines and totals worked out in the database from the prices in Payment settings, payment details the customer entered, who marked it paid and when). One waiting order per customer (unique index). Row-level security: only the platform owner reads rows; nobody writes except through the functions below. Audited | A customer in or after its trial orders what it wants and tells us about its bank transfer; the owner sees it and marks it paid. |
| New table `trial_order_proofs` (the proof of payment: PDF, PNG, JPG or WebP up to 5 MB). Row-level security: only the platform owner reads; kept apart from the order so the file never goes into the audit log | The customer may attach the transfer receipt. |
| New functions `trial_order_quote`, `trial_order_place`, `my_trial_order`, `trial_order_confirm` (the customer's side), `owner_trial_orders`, `owner_order_proof`, `owner_order_paid`, `owner_reminder_resent`, `owner_trials_overview`, `firm_name_of` (the owner's side). All security definer with a fixed search path, executable by `nusuh_app`, not by PUBLIC. `owner_order_paid` converts the SAME customer through the existing `trial_convert`, switches off the optional modules not bought, and marks the order paid; the first invoice is then made and settled in the same transaction by the existing billing functions | The amounts are never taken from the browser. Nothing about posted entries or any existing table's row-level security changed. |

## 0075_trial_setup.sql
| Change | Why |
|---|---|
| New table `trial_setup` (one row per customer: step reached, business type, goals, import-or-fresh choice, skipped, page guides opened, how many times the PDF/picture reader was used, started/completed). Row-level security: only the platform owner can read it; nobody writes except through the functions below. Audited | The guided first-run setup, and the owner's record of how far each trial customer got. |
| New functions `my_setup()`, `setup_save()`, `setup_apply_modules()`, `setup_tour_seen()`, `setup_extract_used()` (the customer's side) and `owner_setup_overview()` (owner only; counts of companies, contacts, documents and people, never the books' contents). All security definer with a fixed search path, executable by `nusuh_app`, not by PUBLIC. `setup_apply_modules` only switches optional modules ON, only in the caller's own company, and only while the customer is in an unpaid trial | The goals the customer picks switch on what it needs; after buying, modules are billed and stay the owner's to change. Nothing about any existing table's row-level security changed. |

## 0076_order_place_lock.sql
| Change | Why |
|---|---|
| `trial_order_place()` takes a short per-customer lock before replacing the waiting order | Two simultaneous clicks made the second one fail with a confusing error (found by the load test). No table changed. |

## 0077_signup.sql
| Change | Why |
|---|---|
| `email_outbox.kind` also allows `signup` | The confirmation e-mail goes through the ordinary outbox. |
| New table `signup_requests` (a request waiting for its e-mail link: name, company, country, city, registration number, the password already hashed, the link's hash, keyed hashes of the e-mail and number and address, 24-hour expiry). Row-level security with no policy and no grant: only the functions below can touch it | Nothing is created until the link is opened, so nobody can start a trial with somebody else's address. |
| New table `trial_fingerprints` (keyed hash of the e-mail in its "same mailbox" form, keyed hash of the registration number, the customer it became; no foreign key on purpose). No policy, no grant | One trial per person and per company, remembered even if the customer is later deleted. |
| New table `signup_events` (every sign-up try, allowed or refused, with the e-mail domain only; immutable; only the platform owner can read it) | The owner's record of who tried and what stopped them. |
| New functions `signup_platform_owner`, `signup_begin`, `signup_take`, `signup_done`, `signup_log_event`, `signup_cleanup` (the server only: they refuse when anybody is signed in, `signup_take` and `signup_done` also allow the owner) and `owner_signup_activity` (owner only). Security definer, fixed search path, executable by `nusuh_app`, not by PUBLIC. Locks are taken per address and per company number so simultaneous requests take turns | Creating the customer, its company, its only user and its 15-day trial happens in one transaction with the same functions the owner uses. Nothing about any existing table's row-level security changed. |

## 0078_self_company_details.sql
| Change | Why |
|---|---|
| New function `self_company_update()` (security definer, fixed search path, executable by `nusuh_app`, not by PUBLIC): lets the person who manages a customer's users change that company's legal form, address, city, VAT status and number, registration date, phone and e-mail, only in their own customer and only for a customer that came through self-service sign-up (it has a record in `trial_fingerprints`) | A self-service company starts without its address and VAT number and could otherwise never complete them, because company details are owner-only (0023). Name, registration number and country stay locked for everybody. No policy was changed; customers the owner created are unchanged. |

## 0079_signup_mail_status.sql
| Change | Why |
|---|---|
| New table `signup_mail` (which outbox e-mail belongs to which sign-up request, by the keyed e-mail hash). No policy, no grant | The owner sees whether each confirmation e-mail was sent, is waiting, or failed, with the e-mail service's error. |
| `signup_mail_log()` (server only) and `owner_signup_activity()` replaced to add the e-mail status, error and attempts (owner only) | A confirmation link that never arrives is usually an e-mail service problem; this shows it instead of guessing. |

## 0080_checklist.sql
| Change | Why |
|---|---|
| New table `checklist_items` (the company's own changes to the checklist: hidden, order, wording of built-in items, and items the Administrator added, at most 30). Readable by the company's members and Administrator; written only by the company's Administrator through `checklist_admin_of()`; only added items can be deleted. Audited | The Administrator sets one list for the whole company without anyone touching code. |
| New table `checklist_ticks` (what was ticked by hand: for the company, or for one person; a period for daily and month-end items). A person reads company ticks and their own only; ticks are added or removed, never edited; company ticks need a posting role, a client role or the Administrator. Audited (insert and delete) | Who ticked what, and when. |
| New table `checklist_hidden` (items a person hid for themselves; own rows only) | Hiding is personal. |
| New functions `checklist_admin_of(company)` (an Administrator who is a member, or one in the company's own firm) and `checklist_people(company)` (how many people are in the company, and whether the caller has two-factor sign-in). Security definer, fixed search path | An Administrator is usually not a member of the company (they never see the books), and the checklist needs the head count without opening the people tables. |

## 0081_dashboard.sql
| Change | Why |
|---|---|
| New table `dashboard_layouts` (a saved home-page layout as a small JSON document: a person's own, the default for a role, or the default for the company; one per person, per role and per company by unique indexes; the document is limited to 30 KB). Row-level security: a person reads and writes only their own layout; the company's and roles' defaults are read by the members they apply to and written only by the company's Administrator (through `checklist_admin_of`, so an Administrator who is not a member can still set them). Audited | Each person customises their own view; the Administrator sets defaults without seeing the books. |
| New trigger `before_dashboard_layout()` (a layout keeps its company, kind, person and role; a role's default can only be for a role of the company's own firm) | Stops a default being pointed at another customer's role. |
| New function `dashboard_my_role(company)` (security definer, fixed search path) | Lets a person read their role's default without opening the memberships table. |

## 0082_invoice_zatca_layout.sql
| Change | Why |
|---|---|
| `billing_settings` gains `seller_name_ar` (100 characters at most, so the QR field fits), `seller_address_ar` and `seller_cr`; `seller_vat`, when given, must be 15 digits | The invoice shows the seller in Arabic and English with its registration number, and the QR code needs a valid VAT number. |
| `billing_invoices` gains `buyer_name_ar`, `buyer_vat`, `buyer_cr`, `buyer_address` | The buyer as it was on the day the invoice was made. |
| New trigger `billing_invoice_buyer()` (before insert, security definer, fixed search path): copies those four from the customer's own company when the customer keeps its own books; a placeholder address is not copied | One place covers every way an invoice is made, and an issued invoice is still never changed afterwards (older invoices are not back-filled). |


## 0083_google_identity.sql
| Change | Why |
|---|---|
| New table `google_identities` (Google's permanent id for an account, one per user and one user per Google id; deleted with the user). Row-level security on, no policy, no grant; audit trigger | Sign in with Google remembers the account by Google's id, so a later e-mail change on the Google side cannot open somebody else's account. |
| New functions `google_sign_in_user(sub, email)` and `google_link_user(sub, user)` (security definer, fixed search path, server only, executable by `nusuh_app`, not by PUBLIC) | The only way the server reads or writes the table: finds the user by Google id, or links a verified matching e-mail the first time; refuses a user already linked to another Google account. |

## 0084_signup_done_flags.sql
| Change | Why |
|---|---|
| `signup_done()` replaced (same signature, same rights): the two owner flags (`same_company_name`, `same_address_often`) are added with `array_append` instead of `fl || 'text'`, which Postgres read as an array and refused ("malformed array literal") | A bug since 0077: a second company with the same name, or a third sign-up from one address within a week, failed at the last step with "Some values are not in the right format" and nothing was created. Found by the Google sign-up browser check; now covered by a test in `test/signup.test.ts`. |

## 0085_erase_customer.sql
| Change | Why |
|---|---|
| New table `erasure_log` (when, who, customer name and kind, how many companies, people and rows). Read-only to the owner, never edited or deleted | A permanent record that a customer was erased, since the customer's own data is gone. |
| New functions `erase_blockers(firm)`, `owner_erase_tenant(firm, name)` (executable by `nusuh_app`; owner only) and `erase_rows`, `erase_firm_data` (engine; not executable by the app) | The owner can erase a removed customer for good, but only one that never used the books: no entry, issued document, payment, e-invoice, payroll, month sign-off, Nusuh invoice or paid order. One transaction; the triggers that protect posted records are switched off only inside it, under exclusive locks, and the foreign keys stay on; a row of another customer that still points at it undoes the whole erase. An audit-log line (`erase`) and an `erasure_log` line are written. `trial_fingerprints` and the sign-up log stay so a company number or mailbox cannot get a second free trial. |
| `owner_tenants()` replaced to add `erase_blockers` for removed customers | The owner's list shows the Delete-for-good button only where it is allowed, and why not otherwise. |

## 0086_google_nonce_once.sql
| Change | Why |
|---|---|
| New table `google_nonce_used` (a hash of each one-time sign-in value that was used, kept a day). Row-level security on, no policy, no grant | A Google sign-in token captured from a browser could be replayed while its one-time value was still valid; now each one-time value works once. |
| New function `google_nonce_take(hash)` (security definer, fixed search path, server only, executable by `nusuh_app`): true the first time, false after | The only way the server reads or writes that table. |

## 0087_erase_lighter_locks.sql
| Change | Why |
|---|---|
| `erase_firm_data()` replaced (same signature and rights): no explicit `ACCESS EXCLUSIVE` lock on the guarded tables any more; switching their triggers off takes `SHARE ROW EXCLUSIVE` (reads go on, writes wait), in one fixed table order | The first version could deadlock with ordinary requests that read the same tables in a different order ("deadlock detected" in the test suite). A reader no longer waits for, or deadlocks with, an erase. |

## 0088_staff_roles.sql
| Change | Why |
|---|---|
| New `staff_permissions`, `staff_roles`, `staff_role_grants`; `users.staff_role_id` (platform people only); built-in roles Owner, Accountant, Reviewer, HR, Support, Viewer | Platform staff with different rights instead of everyone being "the owner". Existing owners are given the Owner role. |
| `app_is_owner()` replaced: true only for an active person whose role is the Owner role | Deny by default: every existing owner-only function (about 80) refuses any other role without being edited. |
| New `app_staff_can(code)`, `my_staff_access()`, `staff_roles_list()`, `staff_role_save()`, `staff_role_archive()`, `staff_members()`, `staff_member_add/update/set_role/set_status()` (app can only execute these; the tables have no grant and no policy) | The only way to manage staff. Guards: nobody changes their own role or status, the last active Owner can never be demoted or suspended, built-in roles are fixed, a role in use cannot be archived, a role change or suspension signs the person out everywhere. |
| Triggers `users_staff_role` (default Owner for rows made outside the app) and `users_staff_role_guard` (a direct UPDATE of the role from the app is refused); audit triggers on the role tables | Defense in depth and a record of every change. |

## 0089_subpay.sql
| Change | Why |
|---|---|
| New schema `subpay`: `settings` (payments_enabled OFF by default, review target 4 hours, order open days), `orders` (SAR only, halalas as bigint, price snapshot, unique reference `NB-XXXX-XXXX-C` with a check character, status), `order_events` (append-only), `submissions` ("I paid": amount, date, bank, bank reference, note, flags), `files` (slip kept apart, sha256, magic-byte check, 5 MB) | Manual bank-transfer payments. An order wraps the customer's waiting trial order; approval runs the existing conversion and first invoice in the same transaction. |
| Status machine trigger `subpay.before_order_status`: only listed moves; amounts, reference, customer and currency never change | The database, not the app, decides what is allowed. |
| Functions (the app role can run only these; the tables have no grant and no policy): `place_order`, `my_order`, `submit`, `queue`, `order_detail`, `file_get`, `recommend`, `reject`, `need_info`, `begin_approve`, `finish_approve`, `settings_get`, `settings_set`, `expire_stale`, `ref_valid` | Customers act on their own order only; people with `payments.view` read; `payments.review` recommends, rejects or asks for more; only the Owner role approves; nobody reviews a payment they placed. |
| Audit triggers on orders, submissions, settings; `order_events` refuses UPDATE and DELETE | Every action is recorded and the trail cannot be changed. |

## 0090_subpay_bank.sql
| Change | Why |
|---|---|
| `subpay.bank_live` (the details customers see) and `subpay.bank_changes` (requests: pending, applied or cancelled; one pending at a time); `subpay.settings.bank_change_delay_hours` (default 24, 1 to 168) | A changed bank account never shows at once: this blocks the "attacker swaps the IBAN" attack. The first details ever entered show at once. |
| Functions `bank_get`, `bank_request` (Owner role only), `bank_cancel` (Owner role), `iban_valid` (Saudi IBAN: SA and 22 digits, mod-97 check), `apply_due`; `settings_set` now has a fourth value (the delay) and refuses switching payments on without bank details | The delay, the validation and the on switch are enforced in the database. |
| `my_order` and `place_order` replaced: they read `bank_live` (not the old billing_settings lines), apply a change whose waiting time is over, and `my_order` says when the account changed in the last 7 days | Customers of the new flow only ever see protected details. |

## 0091_subpay_customer.sql
| Change | Why |
|---|---|
| `GRANT EXECUTE ON FUNCTION subpay.enabled() TO nusuh_app` (reversible: REVOKE) | The customer screen needs one yes/no: are payments by bank transfer switched on. Nothing else is exposed. |

## 0092_order_intent.sql
| Change | Why |
|---|---|
| New `order_intents` (secret token kept only as a hash, module names, clean-up flag, address key, 7-day expiry, claimed by one customer), RLS on, no grant | The website's Order button hands the visitor to the software with only a module selection. The software keeps it on the server so it survives sign-up, the e-mailed link and sign-in. It is never a price. |
| New `terms_acceptances` (customer, person, terms version, time; changes refused by trigger), RLS on, no grant; `signup_requests` gets `intent_hash`, `terms_version`, `terms_at` | Records which terms version a person accepted at sign-up, and when. |
| Functions `order_intent_create` (20 an hour per address, 2,000 an hour in all), `order_intent_peek`, `signup_attach_meta`, `signup_finish_meta`, `order_intent_claim` (customers only; first claim wins; unknown, expired and someone else's look the same), `my_order_intent` | The only way to reach those tables. Reversible: drop the functions and the two tables and the three columns. |

## 0093_expense_currency.sql
| Change | Why |
|---|---|
| `doc_fx_type` now also allows `expense` | An expense can be written in another currency (with the rate typed on it), like a bill. The ledger still holds the converted amounts in the company's currency, the bank leaves the converted amount, and a void reverses the same figures. Employee claims stay in the company's currency. Reversible once no expense is in another currency. |

## 0094_it_expense_account.sql
| Change | Why |
|---|---|
| Adds the expense account 5430 "IT and software expenses" (code range 5430 to 5499) to every existing company that has an expense account; the standard chart template carries it too | A cost for IT and computer services belongs in Expenses and the P&L, not on the asset account 1530 "Computers and IT equipment". (This entry was missing from the log when 0094 was released.) |


## 0095_rooms_contracts.sql
| Change | Why |
|---|---|
| New function `app_is_company_admin(company)`: the firm partner, or the person whose job title may manage users in a company that runs its own books | "Administrator" for contract options means the company's top role (the platform Administrator never sees books). Used by the settings, charge lines and contract-type rules. |
| New `room_settings` (one row per company: maximum stay in days, off by default; governing language, Arabic unless changed; frozen cities, starting with Riyadh; contract terms and cancellation terms in English and Arabic), RLS: everyone on the company reads, only the company administrator writes, audited | Settings that may change with the rules, kept as data not code. |
| New `room_charge_lines` (name, rate in percent, on or off, income account, VAT code; no rate built in, off by default; refused unless the account is an income account), administrator writes, audited, never deleted | Optional extra charges (for example a municipal or tourism charge) added to short-stay bills. |
| `bookings` gets `contract_type` (short_stay default, long_term) and a snapshot of the terms, cancellation terms and governing language taken when the booking is made; trigger `bookings_contract_rules`: only an administrator changes the type and only before contract details exist; a short stay may not exceed the maximum stay when one is set | The contract type decides the required fields; a booking keeps the terms it was made with. |
| `before_booking` replaced (same rules as 0044) so checking a long-term rental out does not need every night billed; trigger `booking_bills_contract` refuses nightly bills on a long-term rental | A rental is billed by instalment, not by the night. |
| New `booking_guest_checks` (ID type, ID number, nationality, who verified, when; no file or picture column; one per short stay), RLS: only people who can post read or write, audit rows carry only the last four characters of the ID number (`audit_identity_row`), never deleted | The guest identity is checked and the details kept; no copy of an ID is stored anywhere. Viewers and reviewers cannot read it. |
| New `booking_tenancies` (landlord and tenant identity, property, city, rent per period, deposit, VAT code, income account, Ejar status and number, last registered rent, non-renewal notice date and who gave it, signed time), same access and audit rules; once signed, only the Ejar fields, the last registered rent and the notice can change | A signed contract is never edited; changes are by addendum. |
| New `booking_addenda` (append only: effective date, new rent, new end date, reason); trigger refuses a rent above the last registered rent when the city is on the frozen list, and moves the booking's end date | Rent-freeze rule enforced in the database as well as on the screen. |
| New `booking_instalments` (the payment schedule; one invoice each, billed once; a billed instalment never changes) | Rent posts to the books as an ordinary invoice. |
| `attachments` gets `booking_id` (the registered Ejar contract): PDF only, only on a long-term rental, kept for good; the owner-of-attachment check now counts five kinds; `before_attachment_change` extended (same rules as 0024) | The registered contract PDF is attached, never generated; a picture (an ID photo) is refused by the database. |
| New function `room_log_identity_access` | Viewing a guest check and exporting the registration record are written to the audit log. |

## 0096_order_intent_pay_first.sql
| Change | Why |
|---|---|
| `order_intents` gets `pay_first` (default false) | The /order page now offers two ways to start: the 15-day free trial, or order and pay now. The choice only decides where the new customer lands after confirming the e-mail (the buy screen, or home). It changes nothing that is priced or owed. |
| New function `order_intent_set_mode(token_hash, pay_first)`: only an unclaimed, unexpired selection changes; unknown, expired and claimed look the same | The /order page records the choice under the secret token. |
| `order_intent_peek`, `order_intent_claim` and `my_order_intent` also return `payFirst` | The screens need it. |

## 0097_company_document_settings.sql
| Change | Why |
|---|---|
| New `company_branding` (accent colour, the "Created with Nusuh Books" line on or off, and the address in parts: building number, street, district, postal code, additional number) | A tax invoice shows the seller's address in parts; the accent colour is the company's own. `companies.address` and `city` are unchanged. |
| New `company_logos` (type, size, width, height, a hash of the bytes, who and when; audited) and `company_logo_files` (the bytes, never audited) | The company logo: PNG or JPEG only, up to 2 MB as sent, resized by the server to at most 600 px wide, kept privately. The audit log records every upload, replace and removal without copying the picture. |
| New `company_document_settings` (per document type: payment terms in days, notes in English and Arabic, paper size; 80 mm only for the simplified tax invoice, enforced by a check) | Defaults used when each of the eight documents is made. |
| New `company_bank_details` (bank, account name, IBAN, SWIFT, show on documents) | The company's own bank account for its invoices and statements (not the platform's subscription bank). |
| All five tables: row-level security (everyone on the company reads; only `app_is_company_admin` writes and deletes), audit triggers on the four detail tables | Only the company administrator changes them; another company and the platform owner read nothing. |


## 0098_manpower.sql
| Change | Why |
|---|---|
| `companies.modules` may now contain `Manpower`; every function that spells out the module list (role keys, default job titles, pricing, order and trial lists) is rewritten from its own current text with `Manpower` added; the standard job titles Client accountant (edit), Client management, Owner and Finance (view) get the new key | Manpower rental is an optional module. It is not for sale yet: the buy panel and the website order refuse it; the platform owner switches it on per company. |
| New function `add_manpower_accounts(company)` and trigger `companies_manpower_accounts`: when a company has the module, accounts 1155, 1160, 1170, 2240, 4110, 4120, 5010, 5215, 5225 (English and Arabic names; cost centre required on 5010, 5215, 5225) are added; none exist without the module; switching it off removes nothing | The owner asked that a company without the module sees no 4110 or other manpower account. |
| New `manpower_settings` (the company's rule values over the defaults in code, and per rule when it was last reviewed and whether it is confirmed) | Every Saudi default is editable per company and shows its source and review date. |
| New `manpower_contracts` (customer, dates, cut-off day, payment terms, overtime, rest-day and holiday bill multipliers, minimum guaranteed hours, retention %, VAT code, default cost centre, pass-through allowed), `manpower_rates` (rate card per role per hour, day or month with effective dates) | The customer contract and its rate card. Trigger: the customer must be one of the company's customers; two rates for one role never overlap in dates. |
| New `manpower_assignments` (worker, contract, role, site, dates, bill rate, shift, status, replacement link, Ajeer number, dates and status) | A worker placed at a customer. Trigger: the worker must be an HRM employee; no two active or planned assignments for one worker overlap unless overlap is allowed; an assignment through Ajeer cannot be active with an expired permit. |
| New `manpower_assignment_pay` (pay on an assignment, kept apart) | Worker pay is HR data: only the HRM-gated routes read or write it. |
| New `manpower_charge_types` (pass-through charges: code, name, mark-up, billable or absorbed) | Optional charges the customer may be billed. |
| All six tables: row-level security (everyone in the company reads; those who may post write), audit triggers | Separation between companies and the audit log. |

## 0099_manpower_timesheets.sql
| Change | Why |
|---|---|
| New `manpower_timesheets` (one per assignment per month; status draft, submitted, customer approved, approved, locked, disputed; who approved and when) and `manpower_timesheet_days` (a row per day: type, hours, and a reason when the day is above the legal maximum) | Monthly timesheets. Trigger: only the allowed status changes (a locked one never changes); days can be changed only while the timesheet is a draft or disputed, only inside its month and the assignment's dates; hours are needed to submit. |
| New `manpower_timesheet_events` (append only: who, when, which step, note; exact order by a sequence number) | The trail of every status change. Update and delete are refused. |
| New `manpower_approval_links` (a hash of the secret, contract, month, expiry) | The customer's no-login link. The secret itself is never stored. |
| New `manpower_customer_decisions` (append only: approved or disputed, the name the customer typed, days disputed, whether staff recorded it or the link did) and `manpower_decision_stamps` (the optional stamp picture, PNG or JPEG up to 200 KB, kept out of the audit log) | What the customer decided, with the name they gave. |
| New functions `manpower_link_peek(hash)` and `manpower_link_decide(...)` (security definer, no login): work only for a link that exists and has not expired; show or change only that contract's timesheets for that month; show hours only (no pay or rates) | The customer's page. A wrong, unknown or expired link looks the same. |
| All tables: row-level security (everyone in the company reads; those who may post write) and audit triggers (not on the stamp bytes) | Separation between companies and the audit log. |

## 0100_manpower_outputs.sql
| Change | Why |
|---|---|
| New `manpower_payroll_inputs` (one per approved timesheet: regular, overtime-type and sick hours, unpaid days; active or withdrawn; flagged late when the month's payroll was already posted) | The existing HRM payroll run adds these hours to its overtime and unpaid days (`computeLine` in `hrmService.ts`). Nothing is paid from here. |
| New `manpower_payroll_adjustments` (an amount, positive or negative, with the timesheet and month it belongs to; the draft payroll it is counted in; the posted payroll that paid it); trigger: once counted in a posted payroll it never changes or is deleted | A change after a payroll was posted is paid or taken back in the next payroll, never by editing the posted one. |
| New `manpower_invoice_lines` (which timesheet and billing period each draft-invoice line came from; active, removed or credited; the invoice and credit note it sits in). A unique index allows one live line of each kind per timesheet and period | Approval creates its invoice lines once; re-opening removes them from a draft invoice or credits them if it was posted. |
| `postRun` also marks the adjustments counted in that payroll as applied; `writeLines` and `updateLine` take already-counted adjustments out of the kept bonus and deductions before recalculating | A recalculated draft payroll never counts an adjustment twice. |
| All three tables: row-level security, audit triggers | Separation between companies and the audit log. |

## 0101_manpower_advances.sql

Manpower rental, step M4: advance salary (separate from the existing employee loans).

| Change | Why |
|---|---|
| New `manpower_advances` (worker, number, amount, reason, status requested/approved/rejected/paid/cleared/cancelled, recovery plan fixed or percent, the worker's signed consent name and date, who asked, who decided, payment date, account and journal entry). Checks: nobody decides their own request; an advance that has been decided or paid does not change; status moves only along the allowed steps | A request is approved by someone else, paid once, and kept as a record. |
| New `manpower_advance_files` (the signed request, PDF/PNG/JPEG up to 2 MB; no audit trigger so the file is never copied into the audit log) | The signed request is kept with the advance and is needed before paying. |
| New `manpower_advance_recoveries` (what each posted payroll or final settlement took back, one row per advance and payroll) | The balance owed is paid minus recoveries; a payroll never takes the same advance twice. |
| `payroll_lines.advance` added; the net-pay check is replaced by `payroll_lines_net_sum_check` (net = gross - absence - sick - insurance - loan - advance - other deductions) | The advance recovery is its own deduction line on the payslip. |
| `eos_settlements.advance_recovered` added; the total-due check is replaced (total due = end of service + leave pay - loan - advance) | The final settlement takes back what is still owed. |
| All three tables: row-level security (read for the company; write for posting roles), audit triggers (not on the file table) | Separation between companies and the audit log. |

## 0102_manpower_accruals_charges.sql

Manpower rental, step M5: month-end accruals and pass-through charges.

| Change | Why |
|---|---|
| New `manpower_accruals` (company, month, kind leave/unbilled/labour, amount, the journal entry and, for unbilled revenue, its reversal entry). One row per company, month and kind | Each month-end entry is posted once; the entries themselves are ordinary posted journal entries and are never edited. |
| New `manpower_charges` (contract, customer, worker, charge type, date, cost, the type's mark-up and billable choice at the time, amount billed, status open/billed/absorbed/cancelled, the draft invoice it sits in). Trigger: only on a contract whose customer agreed to pass-through charges; a billed charge's amounts never change | The customer is charged extra costs only when agreed; the mark-up used is kept even if the type changes later. |
| Both tables: row-level security (read for the company, write for posting roles), audit triggers | Separation between companies and the audit log. |

## 0103_new_prices.sql

New prices: basic package SAR 6,000 once, each additional module SAR 2,000 once, maintenance SAR 1,500 a year; the optional SAR 5,000 implementation stays.

| Change | Why |
|---|---|
| `subscriptions.modules_billed` (list of module names already paid for) | An additional module used to be charged every year; it is now charged once. This remembers which modules are already on an invoice. |
| New `billing_modules_raw(firm)`: the optional modules (now including Manpower) the customer's active companies have on | The quote and the billing run use one list. |
| `billing_quote` rewritten for annual plans: the "extraModules" line is only for modules in use that are not in `modules_billed`, marked `once`, with the module names; the yearly invoice is the maintenance fee only | New price structure. |
| `billing_run` rewritten: after an invoice it adds the billed modules to `modules_billed` (as it already did for the software and implementation flags) | Never charged twice. |
| `trial_order_quote` rewritten: the order's one-time total includes each extra module; the yearly total is the maintenance fee only | The buy panel, the website order and the first invoice agree. |
| Existing subscriptions: `modules_billed` is set to the modules they already have on | Nobody is charged for a module they already had. |
| The active annual plan's prices are set to 6,000 / 5,000 / 1,500 / 2,000 | The owner's new price list (Owner > Payment settings changes them later). |


## 0104 supply dates (master prompt, phase 1: date rules)

A tax document's issue date and time are set by the system when it is issued; the supply date (or supply period) is a separate, editable field and may be earlier.

| Change | Why |
|---|---|
| `documents.supply_date`, `supply_from`, `supply_to` (all nullable dates) and check `documents_supply_period` (`supply_from <= supply_to`) | The date the goods or services were supplied, or the period they were supplied over, kept apart from the issue date. Only used by tax documents (invoice, credit note, debit note). |
| No change to row-level security or the audit trigger | The columns are on `documents`, which already has both; changes to them are in the audit log like every other column. |


## 0105 ZATCA Production per company

Connecting to ZATCA Production needs the host switch (`ZATCA_PRODUCTION=on`) and the platform owner's allowance for that one company. Off for every company by default.

| Change | Why |
|---|---|
| `einvoice_settings.production_allowed boolean NOT NULL DEFAULT false` | Production is allowed company by company, not for the whole site. |
| `before_einvoice_settings_change()` rewritten: setting or changing `production_allowed` raises "Only the platform owner can do this." unless the signed-in user is the platform owner (or no user is signed in, the database owner) | A company's partner, staff or client cannot switch real invoicing on for themselves. |
| New function `set_einvoice_production_allowed(company, allowed)` (SECURITY DEFINER; platform owner only; execute granted to `nusuh_app`) | The owner has no row-level access to a company's rows and that is not weakened; this is the one thing the owner may do there. |
| No change to row-level security or the audit trigger | The column is on `einvoice_settings`, which already has both; changes are in the audit log. |


## 0106 migration and go-live

A company moves from its old books in steps, proves the opening figures with a Migration Report, and goes live when a second person signs off. Going live locks every period before the go-live date.

| Change | Why |
|---|---|
| New table `go_live` (one row per company: status migrating / submitted / live, go-live date (first of a month), target date, who submitted and signed and when, the report as signed) with row-level security (read for the company's members), the audit trigger, no delete, select-only grant | The state of the move, kept and audited. Rows change only through the functions below. |
| New functions `go_live_start`, `go_live_submit`, `go_live_return`, `go_live_approve` (SECURITY DEFINER, execute granted to `nusuh_app`) | Staff who can post start and submit; only a partner or reviewer sends back or signs off, and never the person who submitted. Approval sets the company live and locks every period before the go-live date (existing periods locked, gaps filled with locked periods; refuses a period that crosses the date). |
| No change to the ledger, posted entries or other tables' policies | Locking uses the existing `periods` rule that already rejects postings. |


## 0107 sub-accounts

An account can sit under a parent account of the same type, up to three levels. The parent shows its own balance and the total with its sub-accounts.

| Change | Why |
|---|---|
| New trigger `accounts_parent_check` (function `before_account_parent_change`) on `accounts`: the parent is in the same company and of the same type, not the account itself, no loops, at most three levels, and an account with sub-accounts keeps its type | `accounts.parent_id` existed since 0001 but was unused. The rules are in the database so no screen or import can break them. |
| No change to journal entries or lines, row-level security or the audit trigger | Only the account's place in the tree changes; posted entries are untouched, and changes to `parent_id` are in the audit log like every other column. |

## 0108 owner dashboard and system health

| Change | Why |
|---|---|
| Function `owner_overview()` (SECURITY DEFINER, owner only, read only) returns counts and money totals across customers: customers, trials, subscription invoices per currency, support, e-invoicing, go-live | The owner dashboard. Counts and totals only; no names, emails or books. |
| Function `owner_health()` (same protections) returns database size, migrations applied, email and e-invoice queues, expiring certificates, locked sign-ins and job runs | The System health section. |
| No new tables; no change to row-level security, journal entries or the audit trigger | The owner still cannot read other tables directly. |

## 0109 go-live checklist

| Change | Why |
|---|---|
| Table `go_live_ticks` (company_id, key, done, done_by, done_at), row-level security by company, audit trigger, no-delete trigger | Items no screen can prove (old reports received, users invited, bank agreed, opening VAT checked, client review, stock list) are ticked by a person; unticking sets `done` to false. |
| Function `go_live_tick(company, key, done)` (SECURITY DEFINER): posting roles only, the migration must have started, only the six manual keys | Role and order are checked in the database. |
| No change to journal entries, periods, locks or row-level security elsewhere | The checklist records progress only. |


## 0110 Saudi Arabia only

| Change | Why |
|---|---|
| A guard that stops the migration if any company is outside Saudi Arabia (country other than SA) or any e-invoice uses a scheme other than ZATCA | The owner removed the UAE and Oman from the product; nothing is converted or deleted silently. |
| `companies`: CHECK `companies_country_check` (country = 'SA') and `currency_matches_country` now requires SAR; `ae_trn_format` dropped | The database refuses a company outside Saudi Arabia. |
| `contacts`: constraint `contact_ae_trn` dropped | A customer abroad may carry any tax number; only Saudi VAT numbers are checked. |
| `signup_requests`: CHECK `signup_requests_country_check` (country = 'SA'), NOT VALID | New sign-ups must be Saudi; old rows are left as they are. |
| `einvoices`: CHECK `einvoices_scheme_check` (scheme = 'zatca') | The UAE PINT AE adapter is gone. |
| Not removed: columns `wps_person_id`, `bank_routing`, `compliance_settings.corporate_tax` and `.payroll`, the `emirates_id` document kind, the AE length rule in `iban_valid()` | Dropping them risks data loss for no gain; the screens no longer use them. |

## 0111 Inventory depth: warehouses, stock counts, transfers, price lists

| Change | Why |
|---|---|
| New tables `warehouses`, `item_stock` (quantity of each item in each warehouse), `stock_counts` and `stock_count_lines`, `stock_transfers` and `stock_transfer_lines`, `price_lists` and `price_list_items`, each with `company_id`, row-level security and (except `item_stock`) audit triggers | Several warehouses, counting stock, moving stock between warehouses, and a customer's own prices. |
| `stock_notes`: new columns `warehouse_id` (required), `adjustment` and `count_id`; existing notes and items are moved into one default warehouse per company | Every goods note says which warehouse it moves stock in or out of. Notes made by a stock count are marked and cannot be edited by hand. |
| `item_stock` is changed only by the posting triggers (never by a screen or a direct write); the quantities of an item's warehouses always add up to `items.qty_on_hand`; goods delivered refuse more than the warehouse holds | Stock cannot go negative in one warehouse while another has plenty. |
| One default warehouse per company (unique partial index); the default one and any warehouse that still holds stock cannot be archived | A company always has somewhere to put goods. |
| Posted stock counts and posted transfers cannot be changed or deleted; a transfer posts no journal entry and changes no value; a count posts its gains and losses as ordinary goods notes | Corrections stay by new documents, as with every other posted record. |
| `contacts.price_list_id` with a trigger that checks the list belongs to the same company | A customer's price list. |
| New account 5070 "Stock adjustments" (expense) for every existing company; also added to the chart template | Where count gains and losses go. |
| `default_warehouse(company)` (security definer, checks the caller belongs to the company) | Used when a note or the counter does not name a warehouse. |

## 0112 Ownership by cost centre

| Change | Why |
|---|---|
| New table `ownership_cc_holdings` (owner, cost centre, effective date, percent) with `company_id`, row-level security, audit trigger and a check that the owner and the cost centre belong to the company | An owner can hold a different percentage in each cost centre. Kept by date like the company-wide percentages; a cost centre whose latest rows are all 0 is back on the company-wide percentages. |
| `owner_transactions`: new column `cost_centre_id`; the trigger `before_owner_transaction` also checks the cost centre belongs to the company, and a reversal must carry the same cost centre | Profit shares and dividends declared by cost centre say which cost centre they came from. Nothing already posted changes. |

## 0113 Employee claim form and annual leave by private link

| Change | Why |
|---|---|
| New table `employee_links` (employee, fingerprint of the secret, expiry, stopped-at, last-opened) with `company_id`, row-level security, audit trigger; one live link per employee; a trigger needs an employee with HR details and lets only `revoked_at` change | The private link an employee opens without a password. Only a fingerprint (sha-256) of the secret is kept, never the secret. Last-opened is written at most once an hour so the audit log stays quiet. |
| New tables `employee_claim_submissions`, `employee_claim_lines`, `employee_claim_receipts` with `company_id`, row-level security, audit triggers (not on the receipt picture); triggers: a sent claim changes only from new to converted or declined, lines and receipts are insert-only, categories must be expense accounts of the company, cost centres and the receipt (PDF or PNG/JPG/WebP, up to 5 MB) are checked | What an employee sends. Staff turn it into an ordinary draft claim (`documents` type claim) or decline it with a reason; nothing is posted until the usual claim approval. |
| Public functions `employee_link_peek`, `employee_link_send_claim`, `employee_link_request_leave`, `employee_link_cancel_leave` (security definer, granted to the app role, secret fingerprint in); a wrong, unknown, stopped or expired link returns nothing; limits per link per day (20 claims, 10 leave requests); one lock per employee so two sends at once cannot get past the daily limit or the overlap check | The employee's own page. It sees only that employee's claims, leave, the company's expense categories and cost centres; never pay. Annual leave goes straight into `leave_requests` as requested, for HR to approve. |

## 0114 Company customisation: line defaults and the menu

| Change | Why |
|---|---|
| `company_document_settings`: new columns `default_account_id`, `default_cost_centre_id`, `default_vat_code` (standard, zero, exempt, out of scope), with a trigger that checks the account and the cost centre belong to the company | A company chooses what a new line on its invoice, quotation, credit note, debit note or purchase order starts with. The person writing the document can still change it. |
| New table `company_menu` (`hidden_modules`) with `company_id`, row-level security (everyone in the company reads, only the administrator writes), audit trigger, and a check that Home and Settings are never in the list | A company leaves modules it does not use out of its menu. This tidies the menu only; it grants and removes no access. |

## 0115 ZATCA Production for all companies

| Change | Why |
|---|---|
| Functions `set_einvoice_production_allowed_all(boolean)` and `einvoice_production_counts()` (security definer, platform owner only); the first sets `einvoice_settings.production_allowed` for every Saudi company and returns how many changed | The owner wrote "Stage 2 approved" for all companies. This is only the per-company gate; the host switch ZATCA_PRODUCTION and each company's device onboarding are still needed. No ZATCA call is made by it. |

## 0116 Extra fields on documents

| Change | Why |
|---|---|
| New table `company_document_fields` (label, Arabic label, document types, active or archived) with `company_id`, row-level security (members read, administrator writes), audit trigger; at most 5 active per company; never deleted, only archived | A company defines its own fields (PO number, project, contract number). |
| `documents.custom_values` (jsonb) with a trigger: keys must be this company's field ids, values text up to 200 characters, and frozen once the document is not a draft ("A posted document is never changed.") | The values print at the top of the PDF; they never touch amounts or the ZATCA invoice data. |

## 0117 Onboarding and offboarding checklists (HRM)

| Change | Why |
|---|---|
| New tables `hr_checklist_templates` (the company's standard tasks, never deleted, archived instead), `hr_checklists` (one per employee and kind: onboarding or offboarding), `hr_checklist_items` (the employee's copy of the tasks) with `company_id`, row-level security (company members read; the roles that post write), audit triggers | When someone joins or leaves, staff start a checklist from the standard list and tick tasks off. Tasks only: nothing posts to the ledger or changes pay. |
| Trigger: the employee must be an employee of the same company; a checklist stays with its employee; a task stays on its checklist; who ticked a task and when are set by the database, never taken from the caller | Separation between companies and an honest record of who did what. |

## 0118 Staff assets and employment costs (HRM)

| Change | Why |
|---|---|
| New tables `hr_assets` (items handed to an employee: kind, serial, value, handed out, returned) and `hr_staff_costs` (Iqama fee, work permit, visa, ticket, insurance, training, relocation; amount; months over which it could be claimed back) with `company_id`, row-level security (members read, posting roles write), audit triggers | HR keeps what each person holds and what the company paid to employ them. Records only: nothing posts, nothing is deducted. |
| Trigger: the person must be an employee of the same company; a cost's kind, date and amount are never edited and a voided cost never changes (void it with a reason and enter it again); nothing is deleted | Same care as posted entries, for records people may later rely on. |

## 0119 Saudization target (HRM)

| Change | Why |
|---|---|
| New table `company_saudization` (one row per company: required Saudi percentage 0 to 100 with up to 2 decimals, band name, certificate date, note) with row-level security (members read, the roles that post write) and an audit trigger. | The company types its own required share from its Qiwa / Nitaqat certificate; the app holds no Ministry table. The counts are worked out from employees' nationality when the page opens, so they cannot drift. |
| Trigger: who changed it and when are set by the database; the company never moves. | The caller cannot name another user or company. |
## 0120 history documents

| Change | Why |
|---|---|
| `documents.is_history` (default false), cannot change after insert, cannot be combined with `is_opening` or a foreign currency; only invoice, credit note, bill, supplier credit and expense | Past documents from the old books, kept with their own numbers and dates. |
| Trigger `einvoices_assert_not_history` refuses any e-invoice row for a history document | They were invoiced and reported in the old system; they are never sent to ZATCA or any other scheme. |
| `check_document_complete` skips the category VAT rounding rule for history documents (the line check of 0059, within one halala of its own share, stays) | Their VAT is what the old system declared. |
| No change to journal entries, row-level security or the audit trigger | History documents post through the normal ledger. |

## 0121 reference closing trial balance

| Change | Why |
|---|---|
| New table `go_live_reference` (company, account code, debit, credit): row-level security read for the company's people, audited, written only through `go_live_set_reference()` (SECURITY DEFINER, posting roles, only while the migration is open) | The old system's closing trial balance, kept so the Migration Report can list the accounts where the books differ from it. Nothing is posted from it. |
| No change to journal entries or the audit trigger | |

## 0122 manual customer invoicing

| Change | Why |
|---|---|
| `billing_settings.auto_invoicing` (default false); `billing_run(day, firm DEFAULT NULL)` (the one-argument version is dropped) creates invoices only when it is true, except for the one customer named in `firm` (used when the owner confirms a purchase, so its first invoice is still made), but still cancels a subscription at the end of its period and marks overdue customers past due | The owner makes every customer invoice by hand, so a mistake is not repeated by a job. |
| New function `billing_create_invoice()` (SECURITY DEFINER, owner only): lines, a percentage and/or amount discount (never more than the subtotal), VAT on the rest, invoice number NB-year-n; does not touch the subscription schedule | Manual invoices with discounts; a voided invoice's period can be invoiced again. |
| No change to journal entries, row-level security or the audit trigger; issued invoices are still never edited (the existing trigger) | |

## 0123 owner client issues

| Change | Why |
|---|---|
| New function `owner_client_issues()` (SECURITY DEFINER, owner only, read only): per customer, counts of failed emails, rejected e-invoices, certificates expiring within 30 days and overdue platform invoices; only customers with a count above zero | The System health tab lists which clients are facing a problem. Counts only, never anyone's books. |
| No change to row-level security, journal entries or the audit trigger | |

## 0124 owner dashboard charts

| Change | Why |
|---|---|
| New function `owner_dashboard_charts()` (SECURITY DEFINER, owner only, read only): 12 months of customers and paid revenue by plan (before VAT), 14 days of e-invoices sent and rejected, an estimate of monthly recurring revenue, and a customer table (status, plan, monthly amount, ZATCA state) | The owner dashboard draws charts and a customer table. Counts, totals and statuses only; no journal entry, invoice line or customer book is read. |
| No change to row-level security, journal entries or the audit trigger | |


## 0125 document_discounts
`document_lines` gains `discount_pct`, `discount_amount` (the line's own discount) and `doc_discount` (its share of the document discount); `documents` gains `discount_pct` and `discount_amount`. The line check becomes net = round(quantity x price, 2) - discount_amount - doc_discount, never below zero. A line in another currency cannot carry a discount. No existing row changes (all discounts default to zero).

## 0126 single_bank_details
New function `subpay.bank_shown()` (SECURITY DEFINER, no permission needed) returns the one live bank account from Owner > Payments, or nothing. `my_trial_order()` (the older order page) now reads it. The bank lines kept in `billing_settings` (`bank_account_name`, `bank_name`, `bank_iban`, `bank_swift`) are copied into `subpay.bank_live` once if Payments has no account yet and the IBAN is a valid Saudi one, then dropped, so the account exists in one place only. Customer invoices read the same account.

## 0127 portal_module
The company module list (`companies.modules`) may now include `Portal`, so the customer portal can be bought as an extra module like the others. Every existing company is given `Portal` in the same migration (no one loses a menu they have today); new companies have it only when it is ordered or switched on by the platform owner. No table or row-level security change.

## 0128 document_line_fields
`document_lines` gains two optional columns, `description_ar` (up to 500 characters) and `unit` (up to 20). They are printed on the PDF only (Arabic under the English description; a Unit column when any line has one) and are not in the ZATCA XML. Existing lines are untouched (both empty). No change to row-level security or the audit trigger.

## 0129 warehouse_cost
`item_stock` gains `value_on_hand` (the value of an item in one warehouse; never negative, zero when the quantity is zero), so each warehouse has its own average cost. The posting triggers `before_stock_note_change` (goods notes) and `before_stock_transfer_change` (transfers) are replaced: a receipt adds its value to its warehouse, a delivery must be costed at that warehouse's average (all its value when all its stock goes), a transfer moves value at the sending warehouse's average. `items.qty_on_hand` / `value_on_hand` remain the company totals and are changed by the same posting, so 1300 Inventory still equals the stock value. Existing stock is split over each item's warehouses in proportion to quantity (rounding difference to the warehouse holding the most); no journal entry changes. No change to row-level security.

## 0130 pos_receipts
`restaurant_sales` gains `receipt_ref` (the till's receipt number, up to 60 characters, optional) with a unique index per company, so a POS file sent twice cannot post a receipt twice. Sales entered by hand have none. No change to row-level security; the table stays immutable.

## 0131 signup_account_first

| Change | Why |
|---|---|
| `signup_requests`: `company_name`, `country`, `city` may be empty; new column `confirmed_at`. New functions `signup_confirm` (the e-mail link proves the address; creates nothing; safe to repeat), `signup_set_company` (the company step: checks the registration number against trials, companies and other pending requests) | Sign-up asks only name, e-mail and password first; the company comes after the e-mail is confirmed, and the 15-day trial starts when the company exists. |
| `signup_cleanup` also removes unfinished requests after a week | Nobody is left with an empty account. |
| No change to row-level security, journal entries or the audit trigger | |

## 0132 two_factor_lost_phone

| Change | Why |
|---|---|
| New functions `two_factor_stamp` (pure), `two_factor_lost_info` and `two_factor_turn_off` (server only, SECURITY DEFINER) | "I lost my phone": an e-mailed link turns two-factor off. The link carries a stamp of the current authenticator, so it works once and stops working if the authenticator was replaced. Clearing the secret ends every sign-in. |
| No change to row-level security, journal entries or the audit trigger | |

## 0133 trusted_devices_epoch

| Change | Why |
|---|---|
| New column `users.trust_epoch` (integer, default 1); new functions `trust_epoch_of` (server only) and `sign_out_everywhere` (the signed-in person) | "Sign out of all devices" raises the counter, which ends every trusted device and every sign-in at once. |
| No change to row-level security, journal entries or the audit trigger | |

## 0134 trusted_devices_list

| Change | Why |
|---|---|
| New table `trusted_devices` (user, label such as "Chrome on Windows", created, last used, expires) with row-level security enabled and no policy and no grant: only the functions below read or write it | "Trust this device for 30 days" leaves a row so Settings can list each device and remove one. |
| New functions `trusted_device_add`, `trusted_device_ok` (server only) and `my_trusted_devices`, `remove_my_trusted_device` (the signed-in person, only their own rows); `sign_out_everywhere` also deletes the rows | A removed or expired device is asked for the code again at once. |
| No change to row-level security on any existing table, journal entries or the audit trigger | |

## 0136 role_limits
| Change | Why |
|---|---|
| `client_roles.limits` (jsonb object, max 4,000 bytes): `hideAmounts`, `docTypes`, `hideReports`, `hideDeadlines` | The Administrator decides what a job title sees inside a module, not only none / view / edit. The server applies them to every answer. |
| `client_roles.requires_module` (one of the optional modules, or null) | A job title such as Salesman (needs CRM) cannot be given to people of a company without that module. Checked by the API when a role is assigned. |
| `compliance_custom.audience` (`me` or `everyone`, existing rows `everyone`) | A person's own calendar entries are private until shared. |
| New function `app_client_limits(company)` (security definer, caller's own role only) | The API reads the caller's limits without a second route to the roles table. |
| `add_default_client_roles` now also creates Operations, HR and Salesman, and Commercial may only prepare quotations; the migration runs it for every firm and updates Client accountant (no Reports), Finance (CRM to view) and Commercial only where they are still exactly the earlier defaults | New presets for every firm without touching a role an Administrator has edited. |
| No change to row-level security, journal entries or the audit trigger | |

## 0138 hr_leave_ticket_provisions
| Change | Why |
|---|---|
| `employee_profiles.leave_cycle_months`, `leave_cycle_days`, `ticket_cycle_months`, `ticket_amount` with checks: both leave terms or neither, 6 to 60 months, and `days * 12 >= 21 * months` (the law's 21 days a year is enforced by the database) | The contract says when a vacation is due, how long it is and what the air ticket is worth. No terms means no provision, so books already posted do not move. |
| `payroll_lines.leave_accrual`, `ticket_accrual` (signed, default 0) | What payroll booked for the month. Not part of gross or net, so never on the payslip or in the bank file. |
| New function `add_hr_provision_accounts(company)`; accounts 2240 Leave provision, 2245 Air ticket provision, 5225 Leave accrual expense, 5226 Air ticket expense added to every existing company (and to the chart template). 2240 and 5225 already exist for Manpower companies and keep one meaning. | The provisions need their own liability and expense accounts. |
| New table `employee_vacations` (company_id, RLS on, insert only, audited): the vacation, its approved annual leave, the air ticket cost, how much came from the provision, and the journal entry | The vacation process. A recorded vacation is never changed or deleted. |
| `employee_link_peek` also returns the contract leave terms | The employee's own page shows the same leave balance as HR. |
| No change to row-level security on any existing table, journal entries or the audit trigger | |

## 0139 hr_vacation_pay_family_tickets
| Change | Why |
|---|---|
| `employee_vacations.vacation_pay`, `pay_from_provision` (pay is days x a day's pay; the part that came from the leave provision never exceeds it); the entry check now says an entry exists exactly when something was paid | A recorded vacation pays the vacation pay at the start, out of the leave provision first. |
| `payroll_lines.vacation_days` (informational) | Payroll takes the vacation days off the month's salary (through `absence`) so the salary starts again on the return day; the days are shown on the payslip. |
| `employee_profiles.ticket_family` and new table `employee_family_tickets` (company_id, employee, name, relationship, ticket value, order; RLS on, audited, rows replaced when the contract is saved) | The air ticket can include family members; the ticket provision uses the employee's ticket plus the family's. |
| No change to row-level security on any existing table, journal entries or the audit trigger | |

## 0140 vacation_approvals_role_pause

| Change | Why |
|---|---|
| New table `vacation_requests` (employee, dates, days, ticket cost, bank account, note, status requested / finance_approved / approved / rejected / cancelled, who asked, who approved for posting, who approved the vacation, who rejected and why, the vacation it became). RLS on (members read; posting roles write), audited, never deleted | A vacation is asked for by HR. Nothing is posted until finance approves it for posting and then the owner approves the vacation; only then are the leave approved and the vacation pay and ticket posted |
| Trigger `before_vacation_request`: the request itself cannot be edited; only finance (step) moves it to finance_approved, only the owner step to approved; the asker cannot approve; the owner approval is by someone other than the asker and the finance approver; a rejection needs a reason and comes from the step it is waiting at; only the asker cancels; closed requests stay closed; two open requests for the same days are refused | The rules live in the database so no route can skip a step |
| New function `app_vacation_step(company)` returns 'finance', 'owner' or null from the caller's job title (`client_roles.limits.vacationApproval`) | Admin decides who is which step |
| Standard Finance and Owner job titles carry `vacationApproval` (finance / owner) in `add_default_client_roles`; existing Finance and Owner titles get it if they do not have the key | New and existing firms work the same |
| `app_client_role()` replaced: a job title with `requires_module` (Salesman needs CRM) returns no permissions and cannot approve while the company's modules do not include it | Switching CRM off takes the Salesman role's access away; switching it on gives it back |
| No change to any existing table, journal entry, or the audit trigger | |

## 0141 vacation_approval_steps

| Change | Why |
|---|---|
| New tables `vacation_approval_steps` (company, position 1-5, name) and `vacation_step_approvers` (who may approve each step). RLS on, audited; read by members, written only by people who can approve (`app_can_approve`). An approver must be an active member who can post | The company chooses who approves a vacation, under Approvals > Rules, instead of fixed Finance / Owner job titles |
| New table `vacation_request_steps` (a copy of the steps for each request, with who approved each). Written only by the trigger; read by members | Changing the setup never changes a request already on its way |
| `vacation_requests`: new `current_step`; status is now requested / approved / rejected / cancelled (`finance_approved` rows become requested at step 2); `finance_by/at` and `owner_by/at` are replaced by the per-step rows (existing requests are migrated to two steps, Finance and Owner, with their history) | A request moves through any number of steps |
| Trigger `before_vacation_request` rewritten: only a person on the current step approves or rejects; nobody approves their own request or two steps of the same request; the last approval approves the vacation; a request cannot be asked for when no steps are set, or when a step has nobody but the asker; only the asker cancels. Update policy is now "member", the trigger decides who may do what | The rules stay in the database |
| New functions `vacation_candidates`, `vacation_step_people` (definer rights, to read people the caller cannot read directly) | Names and email addresses for the step people |
| `app_vacation_step()` and the `vacationApproval` job-title limit (0140) are removed; the default roles no longer carry it | Replaced by the steps above |
| No change to journal entries or the audit trigger | |

## 0145 journal_line_contact

| Change | Why |
|---|---|
| `journal_lines.contact_id` (optional, indexed): a manual line can name a customer, supplier or employee | The journal can post to a person by name; their ledger and balance include the line. Existing lines have no person and are not changed |
| Trigger `journal_lines_contact_check`: the person must belong to the entry's company and the line must be on their control account (customer 1100, supplier 2000, employee 2200) | A person's line can never sit on the wrong account or in another company |
| `reverse_entry` copies the person to each reversing line | A reversal puts the person's balance back |
| No change to the audit trigger; posted lines remain unchangeable | |
## 0142 public_document_discounts
`document_public` (the customer's link) also returns the document's discount percentage and, per line, its own discount (with the percentage when typed) and its share of the document discount, so the printed page adds up. Replaces the function only; no table or stored data changes. The in-app and customer-link printouts of invoices, credit notes, quotations and purchase documents now show a Discount column and totals (before discount, discount, taxable amount) when a document has a discount, and look as before when it has none.
## 0137 manpower_industry
| Change | Why |
|---|---|
| `companies_industry_check` also allows `manpower` | Manpower rental is an industry of its own; its companies start with the Manpower, Human resources, CRM and Assets modules. |
| No change to row-level security, journal entries or the audit trigger | |

## 0143 month_closing

| Change | Why |
|---|---|
| New table `month_closings` (company, month end, every answer, note, who and when closed, who and when reopened, the reopen reason). RLS on, audited; read by members of the company, written only by the two functions below | The record of a month-end close; one standing closing per company and month |
| New functions `close_month` and `reopen_month` (definer rights, check the caller's role) and `month_close_roles()` | Closing writes the record and locks the month in one step; reopening needs a reason; a month with a standing sign-off or in a closed year stays locked |
| No change to journal entries or the audit trigger | Tax invoices and credit notes are dated the day they are issued, so they post to the open month |

## 0144 go_live_nothing_to_import

| Change | Why |
|---|---|
| `go_live_ticks.key` also accepts `no_contacts`, `no_opening`, `no_open_documents`; `go_live_tick` accepts the same keys | A company with nothing to import can say so on the import step and move ahead. The tick is kept and audited like the others |
| No change to journal entries or the audit trigger | |

## 0146 Cancel a recorded vacation; opening provisions for existing staff (2026-12-09)

| Change | Why |
|---|---|
| `employee_profiles.opening_leave_provision`, `opening_ticket_provision` (NUMERIC(18,2), default 0, never negative) | Staff who worked before the books started already have leave and ticket entitlement held; the provision they take from starts at that balance |
| New table `vacation_cancellations` (company_id, vacation_id unique, reason, reversal entry, cancelled_by, RLS, audit, no update or delete) | A recorded vacation is never changed; a cancellation is its own record with a reason |
| New view `live_vacations` (`security_invoker`) | Every report reads vacations that were not cancelled |
| New function `cancel_vacation(vacation, reason, date)` (SECURITY DEFINER, posting roles only) and trigger `vacation_cancellations_leave` | Reverses the vacation's entry with `reverse_entry`, records the cancellation, then turns the leave to cancelled. Refused when payroll is already posted for those days |
| No posted entry is edited | The reversal is a new entry |

## 0147 Import history and undo (2026-12-09)

| Change | Why |
|---|---|
| New tables `import_runs`, `import_run_items`, `import_run_undos` (RLS by company, audit, no update or delete) | Every import is written down (kind, file name, counts, who, when); what a customers, suppliers or items run created is kept so it can be taken back exactly; an undo is its own record with a reason |
| New functions `record_import_run`, `undo_import_run` (SECURITY DEFINER, posting roles only) and `row_is_referenced` (not callable by the app directly) | Undo removes never-used customers and suppliers, archives never-used items (items are never deleted), and reverses an opening-balance import with `reverse_entry`. Anything used elsewhere, found from the database's own foreign keys, blocks the whole undo |
| No posted entry is edited | An opening-balance undo is a reversal entry; other posted imports are refused |

## 0148 Company stamp (2026-12-10)

| Change | Why |
|---|---|
| New tables `company_stamps` (details, audited) and `company_stamp_files` (bytes, never audited), RLS: everyone in the company reads, only the company administrator writes | The company's own stamp, kept privately like the logo, so the server PDFs of any member can print it |
| `company_document_settings.print_stamp` (boolean, default false) and trigger `company_document_settings_stamp` | Per document type switch; it cannot be on while no stamp exists |
| No ledger, VAT or e-invoice table is touched | The stamp is a picture on the printed copy only |

## 0149 Logistics, step L1 (2026-12-10)

| Change | Why |
|---|---|
| `companies_industry_check` adds `logistics`; `companies_modules_check` and `client_roles_requires_module_check` add `Logistics`; the module lists spelled out in the database functions are extended | Logistics is an industry and an optional module that a company can buy on its own |
| `add_default_client_roles` and the existing standard job titles: Operations edits Logistics with amounts hidden, Client accountant edits it, Finance, Client management and Owner view it | Operations records the job; only roles with finance access see rates and amounts. Titles a company edited are left as they are |
| New function `add_logistics_accounts` and trigger on `companies` | 4130 Freight revenue and 5310 to 5350 (fuel, maintenance and tyres, tolls and permits, trip allowances, subcontracted freight) exist only while the company has the module; the costs require a cost centre |
| New tables `logistics_locations`, `logistics_drivers`, `logistics_vehicles`, `logistics_rates`, `logistics_jobs` (company_id on every row, RLS by company, audit, no delete) | Places, drivers, vehicles, customer price lists and transport jobs. They point only at companies, users, customers, cost centres, documents and accounts, never at HR, CRM, Assets or Inventory (a test guards this) |
| Triggers `logistics_same_company` and `before_logistics_job_change` | A job's customer must belong to the same company; a job moves only draft, assigned, in transit, delivered (stamped with who and when), invoiced or cancelled, and a closed job cannot change |
| No posted entry is edited; no ledger, VAT or ZATCA logic changes | Step L1 makes no invoice or entry; invoicing from delivered jobs is a later step |

## 0150 Logistics, step L2: vehicle costs (2026-12-10)

| Change | Why |
|---|---|
| `cc_kind` enum gets the value `vehicle` | Each vehicle gets its own cost centre, made by the system, so fuel, repairs and tolls add up per vehicle. Setup cannot edit or reuse it as a parent |
| New table `logistics_vehicle_costs` (company_id, vehicle, optional job, kind, date, the expense document, odometer, litres; RLS by company, audit, insert only) | The link between a vehicle and the expense that posted its cost. The money lives only in the expense and its journal entry |
| Triggers `logistics_cost_document` and `logistics_cost_final` | The document must be an expense of the same company; a recorded cost cannot be changed or deleted (cancel it by voiding the expense) |
| No posted entry is edited; no VAT or ZATCA logic changes | A cost is a normal expense posted with `issueDocument`, with the vehicle's cost centre on its line |

## 0151 Multi-country, step M1 (2026-12-10)

| Change | Why |
|---|---|
| `companies_country_check` is now any two capital letters (was `country = 'SA'`) | The owner reversed the Saudi-only rule of 0110 on 2026-12-10: a company can be in any country. The country list the app offers is in `src/books/countries.ts` |
| `currency_matches_country` is now: three capital letters, and a Saudi company must still be in SAR | A company outside Saudi Arabia keeps its books in its own currency, chosen once at registration |
| New column `companies.timezone` (text, default `Asia/Riyadh`) | The date stamped on a tax document is the company's own local date; every existing company keeps Riyadh time |
| Unchanged: `sa_cr_format`, `sa_vat_format`, `signup_requests_country_check`, `einvoices_scheme_check` | A Saudi company keeps the Saudi CR and VAT formats; self sign-up stays Saudi only; e-invoicing stays ZATCA only, so a company outside Saudi Arabia has no e-invoices |
| No posted entry is edited; no ledger, VAT or ZATCA logic changes | Saudi-only pages (payroll, loans, end of service, Saudization, e-invoicing) are hidden and refused for other countries in code, the Saudi calendar deadlines are left out, and nothing is deleted |

## 0152 Multi-country, step M2: the company's tax name

| Change | Why |
|---|---|
| New column `companies.tax_name` (text, default `VAT`, 1 to 30 characters) | A company outside Saudi Arabia calls its sales tax VAT, GST, sales tax or whatever its country uses; the name is a label on screens and documents, never a rate or a rule |
| No ledger, VAT or report logic changes; no posted entry is edited | The plain tax summary reads the same issued-document figures as the Saudi VAT return worksheet. Every existing company stays `VAT`; a Saudi company is always `VAT` (checked in code) |

## 0153 Multi-country, step M3: a default currency for a customer or supplier

| Change | Why |
|---|---|
| New column `contacts.currency` (`char(3)`, optional, three capital letters) | A customer or supplier abroad can have a default currency; a new document to them starts in it. It only pre-fills the document: nothing is converted or posted by the column, and every existing contact stays empty |
| No ledger, VAT or report logic changes; no posted entry is edited | The country of a contact is now checked against the real country list when it is saved (the column was already two letters); only a Saudi tax number is still format-checked, and the Excel import follows the same country list |

### Multi-country M4 (2026-12-10): no database change

People and pay outside Saudi Arabia (Saudi-only HR features refused for a non-Saudi company, simple leave in days) is a rule change in the code only. No migration, no ledger, VAT or report logic change, and no posted entry is edited.

### Multi-country M5 (2026-12-10): no database change

The printed and on-screen tax name (companies.tax_name from migration 0152) is read where documents and screens are drawn. No migration, no ledger, VAT or report logic change, and no posted entry is edited.

### Commissions on invoices (2026-12-10, migration 0154)

| Change | Why |
|---|---|
| Accounts 2260 Commissions payable (liability) and 5230 Commission expense (expense), added to every company by `add_commission_accounts(company)` and to the chart template | An earned commission is a cost and a debt to the person until it is paid. |
| New table `document_commissions` (one per sales invoice: person, percentage or fixed amount, note, status pending / earned / paid / cancelled, the amount fixed when earned, the earning and payment entries) with row-level security (read for the company, write for the posting roles) and an audit trigger | A private agreement with a member of staff or an outside agent. It is read by no document, PDF, ZATCA or customer-link code. |
| Trigger `before_commission`: only a sales invoice of the same company, only a member of staff or a supplier of that company as the person, set on a draft only; after that only the status moves forward (pending to earned or cancelled, earned to paid, or earned back to pending when the payment that earned it is voided); an earned amount never changes | Posted work is never edited. |
| Trigger `before_commission_delete`: an earned or paid commission cannot be deleted | It is part of the books. |

Earning, paying and taking back (a customer payment voided before the person was paid) are ordinary journal entries (the last is a reversal). No existing table, posted entry, VAT or ZATCA logic changed.

## 0155 Revoke add_commission_accounts from the app role (Deep Check)

| Change | Why |
|---|---|
| `REVOKE ALL ON FUNCTION add_commission_accounts(uuid) FROM nusuh_app` | The function writes accounts into any company id and the application never calls it. Migration 0154 had granted it by mistake; the other `add_*_accounts` functions are not granted. No table, entry or report changed. |

## 0156 The stamp is never printed on tax documents

| Change | Why |
|---|---|
| Any stamp switch already on for tax invoice, simplified invoice, credit note or debit note is turned off | The owner's decision of 2026-12-10. |
| New check `stamp_not_on_tax_documents` on `company_document_settings`: `print_stamp` cannot be true for those four types | The database refuses it even if a screen or an API call tries. |

## 0157 Logistics, steps L3 and L4: billing delivered jobs, supplier bills on a job, trip profit

| Change | Why |
|---|---|
| New column `logistics_jobs.invoiced_amount` (before VAT) and check `logistics_jobs_invoiced_amount`: it is set exactly when `document_id` is set | What a job was billed, fixed when its draft invoice is made, so the trip profit does not depend on later edits to a price list. |
| `before_logistics_job_change` replaced: one new way back, invoiced to delivered, only when `document_id` is cleared and the invoice is still a draft; an issued invoice keeps the job invoiced | Deleting a draft invoice sends its jobs back to the Ready to invoice list. Everything else about the steps is unchanged. |
| New trigger `logistics_jobs_invoice` (`logistics_job_invoice_check`): a job is invoiced only on a sales invoice of its own company and customer | The database refuses an invoice of another customer or another company. |
| New table `logistics_job_bills` (company, job, document), one issued purchase bill to at most one job, with row-level security, audit and a trigger `logistics_job_bill_check` (an issued bill of the same company). Select, insert and delete only | The outside carrier, crane or broker a company pays for a job: the bill stays an ordinary purchase bill; this only says which job it belongs to. Linking is a tag, so it can be undone. |

No new account (freight revenue 4130 and subcontracted freight 5350 came with 0149). Nothing here posts to the ledger by itself.

## 0158 The built-in B2C (walk-in) customer
| Change | Why / what the database now refuses |
|---|---|
| `contacts.is_walk_in boolean NOT NULL DEFAULT false` | Marks the one built-in retail customer of a company: a person with no VAT number, so the invoice is a simplified (B2C) one, issued with VAT |
| Constraint `contacts_walk_in_shape` | A walk-in contact is a customer only (not a supplier or employee) and can never carry a VAT number: a number would make its invoice a standard (B2B) one that needs the buyer's national address |
| Unique index `contacts_one_walk_in` on (`company_id`) where `is_walk_in` | One walk-in customer per company; asking again returns the same one |

No new table, no new account. The audit trigger and row-level security of `contacts` already cover the column.

## 0159 Warehouse space (square metres)
| Change | Why / what the database now refuses |
|---|---|
| `warehouses.area_sqm numeric(12,2)` and `usable_area_sqm numeric(12,2)`, both optional | A warehouse's total and usable floor area. Constraints refuse a negative area, and a usable area larger than the total or given without a total |
| `items.sqm_per_unit numeric(12,4)`, optional | The floor space one unit of the item takes (for example per pallet). Constraint refuses a negative value |

No new table and no new account. Occupied space, free space and the percentage full are worked out from `item_stock` when asked and are never stored, so they cannot disagree with the stock. Nothing here posts to the ledger.
## 0160 Production, step P1: formulas, production orders and the one-step completion

| Change | Why |
|---|---|
| `companies.modules` may hold `Production`; check `companies_production_needs_inventory` | A new optional module. Its materials and finished goods are stock items, so it cannot be on without Inventory (the one allowed dependency; it needs no other module) |
| `client_roles.requires_module` may be `Production`; the default job titles are extended | Finance views it, Operations and the Client accountant edit it, Operations has its amounts hidden; HR and Sales have none |
| Every function that lists the modules is rewritten to include `Production` | The same text replacement as for Logistics (asserts that at least 9 functions changed) |
| Account `5360 Production wastage` (expense, no cost centre required) added only to companies with the module, by trigger `add_production_accounts` | The only ledger account the module needs: materials and finished goods are both on 1300 Inventory, so the books move only for the scrapped share |
| Tables `boms`, `bom_lines`, `production_orders`, `production_order_lines` | The formulas (materials per batch with expected wastage) and the orders (which keep their own copy of the materials, so editing a formula never changes an order already made). Each row has `company_id`, row-level security, the audit trigger; formulas and orders are never deleted (archive or cancel) |
| Trigger `before_production_order_change` | On completion the database itself takes each material out of the warehouse at that warehouse's average cost, puts the good units in at their share, checks the locked period and that a run with a loss has its own journal entry (Dr 5360, Cr 1300, dated and sourced to the order); a completed or cancelled order is final. A hand-made update cannot set the values |
| Triggers on the line tables | A line's `value` can be set only by the completion; the lines of a final order cannot change; a formula cannot use its own finished item as a material |

The only tables that point at the new ones are each other; the new tables point only at companies, users, cost centres, accounts, journal entries, items and warehouses (a test checks it), so Production can be switched off or bought without touching any other module.

## 0161 Production, step P2: conversion costs, normal and abnormal waste (IAS 2)

| Change | Why |
|---|---|
| Account `5360 Production wastage` is now in `cost_of_sales` on the profit and loss (it defaulted to an indirect expense); the `add_production_accounts` trigger inserts it that way | Abnormal waste is part of cost of sales, not an operating expense. Companies that already have 5360 are updated |
| `boms.normal_scrap_pct` (0 to 100) | The waste a formula always has. Normal scrap stays in the cost of the good units (IAS 2.16 excludes only abnormal waste) |
| `production_orders`: `batch_qty`, `normal_scrap_pct` (copied from the formula, so a later formula edit changes no order), `conversion_value`, `excess_value`, `abnormal_scrap_value`; `production_order_lines`: `std_qty`, `wastage_pct` | An order keeps its own copy of the allowance so it can be audited. Existing rows are backfilled from the planned quantity |
| Table `production_order_costs` (kind: labour, variable overhead, fixed overhead, depreciation; the expense account it is recorded in; the amount for the run; the normal capacity for fixed kinds; `amount` = what completion moved into stock) | Conversion costs (IAS 2.12): wages, depreciation and overhead are posted by payroll, the depreciation run and bills as before; completing a run moves the production share into 1300 Inventory. Nothing is rebuilt: the costs stay in their own accounts until moved. Row-level security, audit, grants as the other production tables |
| Trigger `before_production_cost_change` | Only a draft order's costs can change; the account must be an expense account of the same company and not 5000, 5070, 5230 or 5360 (selling, stock adjustment, commission and wastage costs are never part of the cost of stock, IAS 2.16); `amount` can be set only by the completion |
| Function `production_figures(order, good, scrap)` (security definer, checks the caller's companies) | The one place the figures are worked out: materials at the warehouse average, the formula's allowance for the units run, material beyond it (expensed), conversion costs with fixed overhead on normal capacity (IAS 2.13), abnormal scrap and its share of cost, the cost of the good units. The service and the completion trigger both use it, and a test compares it with the TypeScript rules |
| Trigger `before_production_order_change` rewritten | On completion it checks that the entry is Dr 1300 for the conversion costs, Cr each cost's expense account for exactly what that account's costs took on, Dr 5360 / Cr 1300 for the loss, with no other account, and that no expense account is left below zero (a cost cannot be moved into stock twice or before it was recorded) |

The new table points only at companies, users, orders, accounts and journal entries, so Production is still independent of every module except Inventory. Net-realisable-value write-downs, work in progress, by-products and the IAS 2 disclosure splits are not built.

## 0162 Production, step P3: scrap and by-products kept in stock (IAS 2.14)

| Change | Why |
|---|---|
| Table `production_order_outputs` (item, warehouse, quantity, the accountant's estimate of the value per unit, default 0; `value` = what completion recorded) | Waste that is not thrown away is stock: offcuts, reusable scrap, husks and other by-products. It is kept as an ordinary item in a warehouse, so it can be sold, used as a material in another formula, or written off with the stock tools that already exist. Row-level security, audit and grants as the other production tables |
| Trigger `before_production_output_change` | Only a draft order's kept stock can change; the item and warehouse must belong to the company; the item the order makes cannot be kept as its own scrap; `value` can be set only by the completion |
| `production_orders.recovered_value` | The value kept in stock by the run, set only by completing it. `loss_value` now means what was written off to 5360 after it |
| Function `production_figures()` rewritten | It adds the kept stock: the estimate first reduces the loss (abnormal scrap and excess material), the rest reduces the cost of the good units, and it can never be more than the cost of the run (no profit on production; a run that made nothing good can keep value only up to its own loss). Costs of the run = good units + kept stock + written off, a test checks it |
| Completion trigger rewritten | Puts the kept items into their warehouses (item totals and the warehouse sub-ledger together, as for the finished goods) and records the value. The journal entry is unchanged in shape: Dr 1300 for conversion costs, Cr each expense account; Dr 5360 / Cr 1300 for what is still written off. The stock records and the 1300 balance still agree |

The new table points only at companies, orders, items and warehouses, so Production stays independent of every module except Inventory.


## 0163 Bank charges on a payment

| Change | Detail |
|---|---|
| Column `payments.bank_charge` | `numeric(18,2) NOT NULL DEFAULT 0`, never negative. What the bank charged for the payment, in the company's currency, with no VAT. Every existing payment keeps 0. |
| Column `payments.bank_charge_account_id` | The expense account the fee was booked to (an account of the same company, checked in code). Required whenever the fee is more than 0 (check `payments_bank_charge_account`). |
| Account "Bank charges" (5440) | Added to the standard chart for new companies, and by this migration to companies that already have a chart, on the first free code from 5440 to 5499. Skipped for a company that already has an account of that name or has no expense account. No entry is posted. |

The fee is booked in the same entry as the payment: paid out, Dr payables (the payment), Dr bank charges (the fee), Cr bank (payment plus fee); received, Dr bank (receipt less fee), Dr bank charges, Cr receivables (receipt). The invoice or bill is settled by the full payment, and the fee can carry a cost centre. A payment is never edited, so the fee can only be set when the payment is made, and voiding the payment reverses the whole entry including the fee. Row-level security and the audit trigger on `payments` are unchanged and cover the new columns. Reversible: drop the two columns and delete the accounts that have no lines.

## 0164 Advance receipts

| Change | Detail |
|---|---|
| Column `payments.is_advance` | `boolean NOT NULL DEFAULT false`. Money received before any invoice, posted Dr bank / Cr 2160 Customer advances. Only a received, non-refund payment in the company's currency without a bank charge (check `payments_advance_is_a_receipt`). Every existing payment keeps false. |
| Table `advance_receipt_applications` | `id`, `company_id`, `payment_id`, `document_id` (the final invoice), `amount` > 0, `created_at`; one row per invoice and receipt. Row-level security like `advance_deductions`: members read, posting roles insert and delete. Never updated; deleted only while the invoice is a draft. Audited. |
| Function `advance_receipt_left(payment)` | What is left of an advance receipt to apply. |
| Triggers | `before_advance_receipt_application` (same customer, draft invoice in the company's currency, not more than is left or than the invoice); `before_advance_receipt_payment` (an advance receipt credits 2160 for its whole amount); `before_advance_receipt_void` (an applied receipt cannot be voided); `before_advance_receipt_allocation` (an advance receipt takes no allocations). |
| Functions `document_amount_due`, `document_fx_due` | Replaced: the amount due is also lower by the advance receipts applied to the invoice. |
| Function `before_document_advance` | Replaced: on issue the invoice's entry must clear 2160 for the advance invoices deducted plus the advance receipts applied. |

Posted payments and entries are never changed. The VAT treatment of advances is to be confirmed by a qualified accountant before real use.
## 0166 Owner e-invoicing board and the customer's permission to connect

| Change | Detail |
|---|---|
| Table `einvoice_support_grants` | A company's own switch that lets Nusuh Books connect it to ZATCA. One row per grant: `granted_by`, `granted_at`, `expires_at` (checks: later than `granted_at`, at most 7 days), `revoked_at` and `revoked_by` (set together, once). Posting roles of that company insert and revoke; members read. A trigger forces who and when, allows switching off once only, and refuses delete, extension and re-enabling. Audited. |
| Function `einvoice_support_active(company)` | True while a grant is neither revoked nor expired. |
| Table `einvoice_assist_log` | Insert-only list of what the owner did under a grant (`connect` or `finish`, the environment, ok or failed, a short detail). Written only by the new automatic-sender job `einvoice_assist`, readable by the company's members, never changed or deleted. |
| Job `einvoice_assist` | `app_system_company()` accepts it only for a company with an active grant; `before_system_write()` lets it write only `einvoice_devices` and `einvoice_settings`. Every other table keeps its existing refusal. |
| Function `owner_einvoicing_board()` | Owner only. One row per active Saudi company: connection status, certificate days left, accepted and rejected counts for 30 days, how many wait and for how long, the last error, and the end of any grant. No invoice numbers, customers or amounts. |

No row-level security was weakened. The grant never opens the books: the assist job sees the one company, and can write only its e-invoicing connection.

## 0167 Gate pass (Inventory)

| Change | Detail |
|---|---|
| Table `gate_visits` | One row per truck visit: company, number (GP-0001 per company, set by trigger), truck number and type, driver name and Iqama/ID number, phone, transport company, notes, status (inside, left, cancelled), who entered and when, who released it and when, cancel reason. Audited, row-level security (members read their company's rows; posting roles write). Never deleted. |
| Unique index `gate_visits_one_inside` | A truck number (ignoring case and spaces) is inside once at a time per company. |
| Column `stock_notes.gate_visit_id` | The truck a delivery note carries, with a foreign key on (company, visit). Only a delivery note may carry one, and only while the truck is inside; the truck must still be inside when the note is issued (trigger `stock_notes_gate`). |
| Function `app_can_gate(company)` | True for the company Administrator, the firm's own staff (no client title) and a title whose limits say `gateOnly`. |
| Trigger `gate_visits_steps` | Registering and changing a visit needs `app_can_gate`. A truck leaves only when it has at least one delivery note and all its delivery notes are issued; the time and person are stamped. Cancelling needs a reason and is refused once a note is issued (draft notes are freed). A truck that has left or was cancelled cannot change. |
| Standard title "Security" | Added to `add_default_client_roles` (Inventory edit, limits `{"gateOnly":true,"hideAmounts":["Inventory"]}`, requires Inventory) and inserted for firms that already have the standard titles. |
## 0164 Production P4: outside processors, lots and expiry

| Change | Detail |
|---|---|
| Columns `boms.track_lots`, `boms.shelf_life_days` | Whether the formula's output gets a lot number and expiry date, and the shelf life in days (whole days above 0, only with lots on). Existing formulas keep lots off. |
| Columns `production_orders.processor_id`, `track_lots`, `shelf_life_days` | The outside processor (a supplier of the same company, checked by trigger `production_orders_processor`) and a copy of the formula's lot setting taken when the order is saved. A completed order stays final, as before. |
| Cost kind `outside_processing` and column `production_order_costs.bill_id` | The processor's charge, taken from one of its issued bills. Trigger `before_production_cost_bill` requires an issued bill of this company from the processor named on the order, and refuses to move more of the bill into stock than its net total across all non-cancelled orders. The charge is absorbed like any conversion cost (IAS 2.10-12). |
| Table `production_lots` | One lot per completed order with lot tracking: item, warehouse, lot number (unique per item), quantity made, quantity used by production, production and expiry dates. Never deleted; only `used_qty` may rise, never above the quantity made. Row-level security, audit trigger. |
| Table `production_lot_uses` | Which lots an order used as material (first expiry first), insert-only. Row-level security, audit trigger. |

Lots are production traceability only: sales, transfers and stock adjustments do not change them.

## 0165 Production P5: planning

| Change | Detail |
|---|---|
| Columns `production_orders.planned_start`, `planned_end` | Optional planned dates of a draft order. An end needs a start and cannot be before it (check `production_orders_plan_dates`). Completed and cancelled orders keep theirs; the order trigger already makes them final. Existing orders have none. |
| Index `production_orders_planned_start` | For the calendar and the date window of the requirements list. |

The stock check ("can I make N?"), the combined requirements list and the calendar are read-only: they add nothing to the ledger or to stock.

## 0168 Logistics L5: international transport, driver link, storage billing (2026-12-16)

| Change | Why |
|---|---|
| Column `logistics_jobs.international` (default false) | The accountant marks a job as international transport. Billing it makes the invoice zero-rated, and needs the transport document number. |
| Columns `documents.zero_reason_code`, `zero_reason` (both set or both empty, check `documents_zero_reason_pair`) | An invoice can carry its own zero-rating reason (the e-invoice used one company-wide default before). Logistics sets `VATEX-SA-34-1`, The international transport of Goods. Other documents leave them empty and keep the company default. |
| Column `logistics_drivers.employee_contact_id` (unique per company; trigger `logistics_driver_employee` needs an employee of the same company) | A driver can optionally be an employee; the name and Iqama number come from the employee. Pay stays in payroll. Nothing is rebuilt. |
| Table `logistics_storage_contracts` | A customer, what is stored, area in sqm, monthly rate per sqm, VAT code, start and end dates. Row-level security and audit trigger. |
| Table `logistics_storage_bills` (unique per contract and month; updates blocked) | The months already billed, with the document, so a month is never billed twice. Row-level security and audit trigger. |
| Function `add_logistics_accounts` | Also adds account 4140 Storage revenue (and backfills companies that have Logistics). |

## Roles R1 and R2: named rights inside a job title (2026-12-16, no migration)

No table or column changes. The rights are stored inside the existing `client_roles.limits` (added in 0136) as a deny list: `{"rights": {"invoice.issue": false}}`. Only known right names that are `false` are kept (`cleanLimits` in `src/books/roleLimits.ts`, catalogue in `src/books/rights.ts`). A title with none denied is stored and behaves exactly as before, so no existing title changes. Module access (none, view, edit) stays the ceiling: a right can only take an action away from a title that has Edit on the module.

## Roles R3 and R4: more rights, the reports allow-list and named approvers (2026-12-16, migration 0169)

| Change | Why |
|---|---|
| No table change for R3. `client_roles.limits` (0136) gains `onlyReports` (a list; absent = every report except `hideReports`, present = only those, an empty list = none) and seven more names in `limits.rights`: `discount.give`, `expense.record`, `bank.reconcile`, `stock.post`, `payroll.post`, `payroll.pay`, `data.export` | A report added later stays closed to a title that has an allow-list until the administrator ticks it. A title with neither behaves exactly as before. |
| New table `approval_rule_approvers (company_id, kind, user_id)`, RLS on, audited | The administrator names who decides bills, supplier payments and customer credit notes. Nobody named = anyone whose title may approve, as before. |
| New functions `user_can_approve(company, user)`, `app_may_decide(company, kind)`, `approval_candidates(company)`, `approval_named(company)` | `app_may_decide` only narrows `app_can_approve`: a named person must already be able to approve, and if none of the named people can approve any more the kind falls back to "anyone who may approve", so a request is never stuck. The two list functions read `users` with definer rights because a person's row is not visible to every member. |
| `before_approval_request_change()` replaced | An approve or reject now asks `app_may_decide`, so the database refuses a decision by someone who is not named, whatever route is used. The rest of the function is as in 0026. |

## ZATCA B2C reporting in the sandbox, and test invoices for the Simulation stage (2026-12-16, migration 0170)

| Change | Why |
|---|---|
| `einvoice_devices.stamp_certificate text` (nullable) | ZATCA's developer-portal sandbox gives every device the same sample production certificate, which carries no key of ours, so every simplified (B2C) invoice failed with `publicKey_QRCODE_INVALID`. Only in the sandbox the compliance certificate (which does carry the device's key) stamps invoices and the production login only sends them. Empty everywhere else: for Simulation and Production a production certificate for another key is still refused (`cert_mismatch`). |
| New table `einvoice_test_runs` (RLS on, audited, rows never changed or deleted; read by members, written only by the company Administrator) | The private log of TEST invoices an Administrator sends from Settings > ZATCA integration while the company's device is in Simulation. A test invoice is never a document: no number, ledger entry, customer balance, VAT or report figure. The log keeps what was sent and ZATCA's answer, on its own chain (`icv`, unique per device) so the device's real counter never moves. |
| Behaviour, no schema: with an active device in Simulation, issuing a real invoice no longer makes or sends an e-invoice | A rehearsal must not send real invoices to ZATCA or count them. `GET /api/companies/:id/einvoicing/mode` now also says `sends`. Sandbox and Production are unchanged. |

## Bad debts, phase 1: write off a customer's debt (2026-12-17, migration 0175)

| Change | Why |
|---|---|
| Account "Bad debts" (expense, first free code from 5450) added to every existing company that has a chart; 5450 added to the standard chart | Where a written-off debt is booked. |
| New tables `write_offs`, `write_off_allocations`, `write_off_recoveries` (RLS on, audited, never deleted; written by the posting titles; rows are only ever updated to record a reversal or a void) | A write-off posts Dr Bad debts / Cr Receivables (the customer on the receivables line) and lowers what each invoice it is allocated to still owes. A recovery is Dr bank or cash / Cr Bad debts. The database checks that the entry is exactly that, that the allocations add up to the amount, that an invoice is the customer's own, issued, in the company currency and owes at least the amount, and that the VAT recorded across write-offs never exceeds the invoice's VAT. |
| `document_amount_due` and `document_fx_due` replaced | Both also subtract the write-offs that have not been reversed, so the open list, the ageing, reminders and statements agree with the ledger. |
| Behaviour: the VAT inside a write-off is recorded only | No VAT adjustment is made; relief is a later phase once its conditions are confirmed. |
## Gate desks, step 1: any goods note can carry the truck (2026-12-17, migration 0173)

| Change | Why |
|---|---|
| `gate_visits.release_reason text` (nullable), with a check that it exists only when the truck has left | A truck that carries no goods (an empty truck, a visitor) may leave only with a stated reason, recorded with who and when. A truck with goods never needs one (the trigger clears it). |
| `before_stock_note_gate()` replaced (same trigger): a goods-received note as well as a delivery note may carry a truck that is inside; a stock adjustment may not | Trucks that bring goods in now have a gate record too. The "truck must be inside" rule and the foreign key to the same company are unchanged. |
| `before_gate_visit_change()` replaced (same trigger): a truck is Ready when it has at least one goods note of either kind and every goods note on it is issued; no goods leaves only with a reason; drafts always block the exit | The 0167 rule counted delivery notes only. Who may run the gate, a truck inside once, a left truck never changing and the cancel rules are as in 0167. |
| `add_default_client_roles()` replaced (string-patched like 0167): the standard title **Storekeeper** (Inventory edit only, `hideAmounts: ["Inventory"]`, needs the Inventory module, `pos_mode` true so it opens the warehouse desk); firms that already have the standard titles get it too | A person at the warehouse desk with no books menu. `pos_mode` is written only when the title is created, so an Administrator who turns the counter off is not overruled when the standard titles are added again. |

## Gate desks, step 2: vehicle and driver details on a goods note (2026-12-17, migration 0174)

| Change | Why |
|---|---|
| `stock_notes.vehicle_number`, `driver_name`, `driver_id_number` (all nullable text), with the check `stock_notes_driver_all_or_none` | The three details a gate needs, kept on the received or delivered note itself, typed by whoever issues it when the company has no Security user. All three or none, so a note never carries half a driver. |
| `before_stock_note_gate()` replaced (same trigger): blank details become NULL; with a gate truck, the truck's details are copied onto the note when the note is created, when its truck changes, and when the draft is issued | With Security at the gate the details are typed once, at the gate. A correction made at the gate before the note is issued reaches the note; once the note is issued it keeps what it had. Typed details are ignored when a gate truck is picked. A posted note is still never changed (the existing immutability trigger is untouched). |

## A customer's salesman (2026-12-19, migration 0176)

| Change | Why |
|---|---|
| `contacts.salesman_id` (nullable, references `contacts`) with trigger `contacts_salesman`: only a customer has one, and it must be an active employee contact of the same company | The salesman is chosen on the customer from the existing staff (owner's decision), not on the invoice, and needs no CRM or HR module |
| `document_salesmen` (`document_id` primary key, `company_id`, `salesman_id`, `set_by`, `set_at`) with trigger `document_salesmen_before`: invoices, debit notes and credit notes only, the salesman a member of staff of the same company; audited; RLS read for members, insert and update for posting roles | Every sales invoice sits under its customer's salesman at the time. A separate table, because a posted document is never edited. Not read by any PDF, ZATCA file or customer link |
| `contact_salesman_changes` (customer, from, to, `moved_count`, `changed_by`, `changed_at`), insert only (trigger refuses update and delete); audited; RLS | Each change of a customer's salesman is kept with who made it and how many documents moved |
| No data is changed for existing customers or documents: a document without a row counts as "No salesman" | Nothing is guessed. Assigning a salesman to an existing customer moves its unpaid documents (drafts; issued invoices and debit notes with an amount due; the credit notes of the invoices that move); paid documents stay as they are |


## Spread a cost over months (2026-12-20, migration 0177)

| Change | Why |
|---|---|
| The account "Prepaid expenses" (asset; the first free code from 1210) is added to every company that has a chart, and to the standard chart | The cost of a quarterly rent or an annual insurance waits here until its month is released |
| `document_lines.spread_months` (2 to 60) and `spread_from` (the first of a month), both or neither, with trigger `document_lines_spread`: bills, expenses and supplier credits only, never an opening or imported document, and only a line on an expense account | A line can say "spread over N months from month M" |
| `prepaid_schedule` (company, document, line, month, signed `amount` in the company's currency, expense and prepaid accounts, cost centre, `released_at`, `released_by`, `released_entry_id`), unique per line and month; trigger `before_prepaid_schedule`: written once when the document is issued, never edited or deleted, a row is released once, and the shares of up to the bill's own month are expensed in the bill's own entry; deferred trigger `prepaid_schedule_sums`: the shares of a line add up to its net (negative on a supplier credit); audited; RLS read for members, insert and update for posting roles | The record of each month's share, so the reports and the month-end release agree with the bill |
| No data is changed for existing bills: a line with no spread posts as before | Nothing is guessed |
| Posting: Dr the expense account only for the bill's own month and any earlier month; Dr Prepaid expenses for the rest; the VAT and payable lines are unchanged. A release is one entry per month (`source_type = 'prepaid_release'`), Dr expense / Cr Prepaid expenses | VAT reads the bill's own lines and date, so it never moves |


## Financing: leases and assets bought on instalments (2026-12-20, migration 0178)

| Change | Why |
|---|---|
| Four accounts are added to every company that has a chart, and to the standard chart, each at the first free code in its range: "Right-of-use assets" (asset, from 1540), "Lease liabilities" (liability, from 2300), "Financing liabilities" (liability, from 2310) and "Bank interest and finance costs" (expense, from 5460) | A lease books a right-of-use asset against a lease liability (IFRS 16); a purchase on instalments books the asset in its own account against a financing liability; the interest of each instalment is an expense |
| `financings` (company, number, kind `lease` or `purchase`, name, supplier, start date, term in months, frequency, timing, yearly rate, amount financed, paid at start, the asset, liability, interest and bank accounts, cost centre, optional asset-register link, status `draft` or `active`, `start_entry_id`), with trigger `before_financing_change`: the accounts must be of the right type and company, the bank must be a bank or cash account, a draft becomes active only with a schedule that clears and a start entry of `source_type = 'financing_start'`, an active financing changes only its names and notes, and only a draft is deleted | The terms and the start entry are fixed once it begins, as a posted entry is |
| `financing_instalments` (financing, no, due date, payment, interest, principal = payment minus interest, balance, `entry_id`, `paid_on`, `paid_by`), unique per financing and number, with trigger `before_financing_instalment`: the schedule is frozen once started; only the payment entry can be set, it must be a `financing_payment` entry of that very instalment, an earlier instalment must be paid first (a reversed payment counts as unpaid), and an entry is replaced only if the old one was reversed; function `financing_schedule_ok` checks that the principal adds up to the amount financed and the balance reaches nothing | The liability can only fall by what the schedule says, in order |
| Row-level security on both tables: members read their company's rows, those who may post write them; audit triggers on both | Separation between companies, and every change in the audit log |
| No data is changed for existing companies other than the four new accounts | Nothing is guessed |
| Posting: the start is Dr the asset account (the financed amount plus what is paid at the start) / Cr the lease or financing liability (the financed amount) / Cr the bank (paid at the start). Each instalment is Dr the liability (principal) and Dr bank interest (interest) / Cr the bank (payment) | Principal reduces what is owed; interest is an expense. VAT is not handled here (a supplier's VAT is entered as an ordinary bill) |

## Retail storekeeper (2026-12-21, migration 0180)

| Change | Why |
|---|---|
| A standard job title "Retail storekeeper" (Arabic أمين مخزن التجزئة) is added to `add_default_client_roles` and to every firm that already has the standard titles (a firm that deleted another title does not get it back): Inventory and Sales edit, every other module none, no hidden amounts, cannot approve, needs the Inventory module, counter only (`pos_mode`) | A shop's counter person sells goods over the counter (the counter's invoice needs Sales) and sees the prices; the Storekeeper title hides them |
| `pos_mode` is set only for a title being created now, as for the Storekeeper | An Administrator who turned the counter off for the title is not overruled the next time the standard titles are added |
| No table, column or policy changes, and nothing posts to the ledger | The title is a row of `client_roles` |
| Code, not schema: a counter sale paid at the counter with no named customer is made to the company's walk-in customer (a simplified invoice with VAT); a sale on account still needs the customer named. New routes `GET /counter/sales` (the day's counter sales) and `GET /counter/sales/:doc/receipt` (the 80 mm receipt of a counter sale only), both needing Inventory or Restaurant and Sales | The retail till |

## Restaurant till: table number, order number and kitchen ticket (2026-12-22, migration 0182)

| Change | Why |
|---|---|
| `restaurant_sales` gains `table_no` (text, up to 20 characters, may be empty), `order_no` (positive whole number) and `order_date`; `order_no` and `order_date` are both set or both empty | A sale at the till can name a table, and every till sale carries the day's order number the kitchen calls out. Sales from a till file import and sales made before this have neither, and stay as they were |
| A unique index on `(company_id, order_date, order_no)` where the number is set | One order number per company per day, whatever happens; the counter below already makes sure of it |
| New table `restaurant_order_counters (company_id, order_date, last_no)`, one row per company per day, row-level security as for `document_sequences` (read by the company's people, written by people who may post) | A sale takes the next number inside its own transaction, so a sale that fails gives its number back and a day's numbers have no gaps. Two sales at the same moment wait for each other on the row and get different numbers |
| The order numbers and table are written once with the sale and never change | `restaurant_sales` already refuses updates and deletes |
| Code, not schema: `POST /restaurant/sales` takes an optional `tableNo` (error `err.tableLong` above 20 characters) and returns `orderNo`, `orderDate`, `tableNo`; the order number's day is the company's own day. The POS file import and demo data sell with `noOrder`, so a receipt from a file never takes a number at the till | The till's counter is the till's alone |
| Code, not schema: new `GET /restaurant/sales/:doc/kitchen-ticket` (80 mm PDF: order number, table or takeaway, time, items with quantities, no prices, VAT or totals; marked not a tax invoice; 404 for any document that is not a till sale). The customer's receipt gains two printed-only lines (order no., table), not part of the signed invoice, its XML or its QR code | The kitchen prepares from the ticket; the customer's receipt stays the tax invoice |

## Waste at the restaurant counter: a reason, and its own account (2026-12-23, migration 0183)

| Change | Why |
|---|---|
| `stock_notes` gains `waste_reason` (`spoiled`, `spilled`, `remade`, `staff_meal`, `other`, or empty) with a check that only goods out, and not a stock-count adjustment, can carry one | A restaurant's goods out is materials that went to waste. The reason says why; a note without one is an ordinary delivery and is unchanged |
| `check_stock_note_head` also refuses a note with a waste reason that is not goods out, that is not charged to account 5370, or that names a customer | The screen and the service already do this; the database stops a hand-made update from moving waste into cost of sales |
| New expense account 5370 Food waste (Arabic name too), shown in the cost of sales group, added by new functions `add_restaurant_accounts` and a trigger on `companies.modules` while a company has the Restaurant module; restaurants that already exist get it in this migration. It stays once added | The profit and loss shows what is thrown away apart from the cost of the dishes sold. Same method as the logistics and production accounts |
| A posted note's reason never changes | `before_stock_note_change` already refuses any change to a posted goods note; the audit log records the reason with who made the note |
| Code, not schema: `POST /stock-notes/quick` takes an optional `wasteReason`; errors `err.wasteReason`, `err.wasteType`, `err.wasteCustomer`, `err.wasteAccount`. The notes list and note carry `wasteReason`. The counter's warehouse desk calls goods out "Waste" for a restaurant and asks for the reason | Plain words for the cashier; no new endpoint |
| `setup_company_books` now adds 5370 for a restaurant at the end, treats a client as already set up only when it already has its months (periods), not when it has any account, and lets a chart account replace a module account of the same code (the chart wins, as when the chart came first) | **A fix found on the way.** A client is created with its industry's modules, and logistics, manufacturing, manpower (and now restaurant) add their own accounts the moment the company row is made, so the chart setup refused every such client with "This client's books are already set up." Registering a logistics, manufacturing or manpower client failed. Tests register one of each |

## Edit a posted record: reverse and replace, linked (2026-12-24, migration 0184)

| Change | Why |
|---|---|
| `journal_entries.replaces_entry_id` (unique, references `journal_entries`) and a BEFORE INSERT trigger `entries_check_replaces`: the replaced entry must be in the same company, must not itself be a reversal, and must already have a reversal | An edit reverses the original and posts the corrected entry in one step; the link tells the screen and the auditor which entry replaced which. The posted entry itself is never changed |
| `documents.replaces_document_id` (unique, references `documents`) and trigger `documents_check_replaces`: same company, same type, and the replaced document must be voided | Same link for an expense or supplier bill that was corrected |
| `doc_status_by_type` now lets a **bill** be `voided` like an expense; `before_document_update()` voids a bill only when it has no live payment allocation and no issued credit or debit note (it keeps its existing rules for an expense) | A corrected supplier bill voids the original. The database, not only the service, refuses to void a bill someone already paid |
| `bank_statement_lines.booked_entry_id` (references `journal_entries`), set when a line is booked from the bank screen; `before_statement_line_change()` no longer counts it as a change to the bank's own record, and clears it when a line is unmatched. Lines booked before this are filled in from the entry or expense they made | A booking made from the bank screen can be changed: the line remembers which entry it made so that entry can be replaced |
| Code, not schema: `POST /api/entries/:id/edit`, `POST /api/documents/:id/correct`, `POST /api/bank-lines/:id/rebook` (rights: journal.post and journal.reverse; the document's issue right; bank.reconcile); `src/books/editPosted.ts`. Errors `err.editSystemEntry`, `err.editReversal`, `err.editAlreadyReversed`, `err.editType`, `err.editAlreadyReplaced`, `err.editHasPayment`, `err.editHasNotes`, `err.editSpread`, `err.rebookNotBooked` | Posted rows are still never updated or deleted; every edit is a reversal plus a new posting, in one transaction |

## Attachments of a replaced expense or bill can be removed (2026-12-24, migration 0185)

| Change | Why |
|---|---|
| `before_attachment_change()` (the 0095 version) treats the attachments of a **voided document that has a replacement** (`documents.replaces_document_id`) like those of a draft: they may be removed. Every other issued document, and every other kind of attachment, keeps the rule that attachments are kept (added to, never removed) | An edit leaves the attachments where they were and copies none to the corrected record; the owner asked that the person may then remove them from the replaced one if they want. The removal is audit-logged by the existing `attachments_audit` trigger |
| Code, not schema: the replaced record's view lets a user who may post remove its attachments (string `att.replacedHint`) | The button appears only on a record that has been replaced |

## Edit an expense or supplier bill in place, keeping its number (2026-12-25, migration 0186)

The owner's call: editing expense 0025 leaves 0025, and the old version no longer appears as a separate voided record. Ledger entries and lines are still never edited: the original entry is reversed and the corrected entry replaces it (`journal_entries.replaces_entry_id`, 0184).

| Change | Why |
|---|---|
| New table `document_versions` (company, document, version number, number, the entry and the reversal of that version, `snapshot` jsonb of the header and lines, editor, time), RLS read-only for the company, audit trigger, and `forbid_change` on update and delete | The earlier version of an edited document is kept, read-only, with who and when |
| `begin_document_edit(p_id, p_reversal)` (SECURITY DEFINER, execute for `nusuh_app`, revoked from PUBLIC): needs posting rights, an issued expense or bill, a reversal of its entry, no live payment or issued credit/debit note on a bill, no spread; stores the version and reopens the document as a draft with a transaction-local flag `app.editing_document` | The one controlled way back to a draft |
| `before_document_update()` allows `issued` to `draft` only for an expense or bill, only while that flag names the document, and only when nothing but status, number, entry and issue fields change | No other path can reopen a posted document; invoices, credit notes and debit notes still cannot be changed |
| `before_attachment_change()` also lets the attachments of an expense or bill that has versions be removed | The person may remove an attachment after editing; all other issued documents keep theirs |
| Code, not schema: `correctDocument` and `rebookBankLine` in `src/books/editPosted.ts` edit in place; `issueDocument` takes an optional `keep` (number and replaced entry); `getDocument` returns `versions`; History card and strings `doc.history.*`, `att.editedHint` | Same-number editing and its screen |

## Retail as its own module (2026-12-26, migration 0188)

| Change | Why |
|---|---|
| `companies_modules_check` also allows `'Retail'`; new `companies_retail_needs_inventory` check (Retail needs Inventory) | Retail sells from Inventory's items and stock; the database refuses it without Inventory, as it does for Production |
| `client_roles_requires_module_check` also allows `'Retail'` | A title can be offered only where Retail is on |
| The nine functions that spell the list of modules are rewritten from their own definitions with `'Retail'` added | Billing, trial orders, setup and the role lists see the new module |
| `add_default_client_roles` is rewritten: the Retail storekeeper has Retail and Sales (no Inventory) and requires Retail; the accounting titles can look at Retail | The shop's counter is separate from the warehouse |
| Data: companies whose people already hold the Retail storekeeper title get Retail switched on; existing Retail storekeeper titles become Retail and Sales; the standard titles get a Retail level | Nobody loses the till they have |
| Code, not schema: `Retail` in `OPTIONAL_MODULES`, `ROLE_MODULES`, `DEFAULT_MODULES.retail`; the counter and item-read routes accept Retail in `src/api/permissions.ts`; the Retail pages (`web/src/retail/Retail.tsx`), menu, owner console and trial order | The module's screens and rights |
