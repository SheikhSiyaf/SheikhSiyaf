// Bulk import rules, shared by the API, the web app and the demo: what each kind of import holds, the template,
// reading the header row (English or Arabic, any order, extra columns ignored), and the checks a row must pass
// on its own. Checks against the books (duplicates, account codes) are in importService.ts.
import { isCountry } from './countries.js';

export const IMPORT_KINDS = ['customers', 'suppliers', 'items', 'accounts', 'opening', 'open-invoices', 'open-bills', 'assets', 'history-invoices', 'history-bills', 'history-expenses', 'history-payments', 'history-journals', 'history-bank', 'reference-tb'] as const;

/** Kinds that are added one row at a time (each row is several database steps) and so can be sent in parts: a part is a whole request of its own. The others (opening balances, journals, a bank statement, the reference trial balance) are posted whole and go in one request. */
const PER_ROW_LIMIT: Partial<Record<(typeof IMPORT_KINDS)[number], number>> = {
  // One database step per row (measured): 300 rows is about 300 steps, a few seconds even on a slow remote database.
  customers: 300, suppliers: 300, items: 300,
  // Several steps per row (a past invoice measured at 11): kept small so a part stays far inside the time the host waits for an answer, even on a slow database.
  accounts: 100, assets: 50, 'open-invoices': 50, 'open-bills': 50,
  'history-invoices': 50, 'history-bills': 50, 'history-expenses': 50, 'history-payments': 50,
};
/** The most data rows one run request does for this kind, or null where the kind must go in one request. Shared by the server (it refuses more) and the screen (it sends a big file in parts). */
export function runRowLimit(kind: (typeof IMPORT_KINDS)[number]): number | null { return PER_ROW_LIMIT[kind] ?? null; }
export type ImportKind = (typeof IMPORT_KINDS)[number];
export interface Column { key: string; en: string; ar: string; required?: boolean; example: string; aliases?: string[] }

const contact: Column[] = [
  { key: 'name', en: 'Name', ar: 'الاسم', required: true, example: 'Gulf Steel Trading', aliases: ['customer', 'supplier', 'company', 'العميل', 'المورد'] },
  { key: 'nameAr', en: 'Arabic name', ar: 'الاسم بالعربية', example: 'الخليج للحديد' },
  { key: 'vatNumber', en: 'VAT number', ar: 'الرقم الضريبي', example: '300000000000003', aliases: ['trn', 'tax number', 'vat no', 'الرقم الضريبي للمنشأة'] },
  { key: 'crNumber', en: 'CR number', ar: 'السجل التجاري', example: '1010101010', aliases: ['cr', 'commercial registration', 'trade licence'] },
  { key: 'email', en: 'Email', ar: 'البريد الإلكتروني', example: 'accounts@gulfsteel.example', aliases: ['e-mail'] },
  { key: 'phone', en: 'Phone', ar: 'الهاتف', example: '+966 11 000 0000', aliases: ['mobile', 'telephone', 'الجوال'] },
  { key: 'address', en: 'Street', ar: 'الشارع', example: 'King Fahd Road', aliases: ['address', 'العنوان'] },
  { key: 'buildingNumber', en: 'Building number', ar: 'رقم المبنى', example: '1234' },
  { key: 'district', en: 'District', ar: 'الحي', example: 'Al Olaya' },
  { key: 'city', en: 'City', ar: 'المدينة', example: 'Riyadh' },
  { key: 'postalCode', en: 'Postal code', ar: 'الرمز البريدي', example: '12211', aliases: ['zip', 'po box'] },
  { key: 'country', en: 'Country', ar: 'الدولة', example: 'SA' },
  { key: 'paymentTermsDays', en: 'Payment terms (days)', ar: 'مدة السداد (أيام)', example: '30', aliases: ['terms', 'payment terms', 'credit days'] },
];
/** Optional on everything that posts an income or expense line: the name of a cost centre. Left empty, the run's choice (or Head office) is used. */
const costCentreCol: Column = { key: 'costCentre', en: 'Cost centre', ar: 'مركز التكلفة', example: 'Head office', aliases: ['cost center', 'branch', 'cost centre name', 'مركز التكلفة', 'الفرع'] };
export const COLUMNS: Record<ImportKind, Column[]> = {
  customers: contact,
  suppliers: contact.map((c) => (c.key === 'name' ? { ...c, example: 'Najd Wholesale' } : c.key === 'nameAr' ? { ...c, example: 'نجد للجملة' } : c)),
  items: [
    { key: 'sku', en: 'Code', ar: 'الرمز', required: true, example: 'BEAM-6M', aliases: ['sku', 'item code', 'رمز الصنف'] },
    { key: 'name', en: 'Name', ar: 'الاسم', required: true, example: 'Steel beam 6m', aliases: ['item', 'description', 'الصنف'] },
    { key: 'nameAr', en: 'Arabic name', ar: 'الاسم بالعربية', example: 'جسر حديد 6م' },
    { key: 'unit', en: 'Unit', ar: 'الوحدة', example: 'pcs' },
    { key: 'salePrice', en: 'Sale price', ar: 'سعر البيع', example: '450.00', aliases: ['price'] },
    { key: 'reorderLevel', en: 'Reorder level', ar: 'حد إعادة الطلب', example: '10' },
  ],
  accounts: [
    { key: 'code', en: 'Code', ar: 'رمز الحساب', required: true, example: '5450', aliases: ['account code', 'account no', 'الرمز'] },
    { key: 'name', en: 'Name', ar: 'اسم الحساب', required: true, example: 'Marketing', aliases: ['account', 'account name', 'الاسم'] },
    { key: 'nameAr', en: 'Arabic name', ar: 'الاسم بالعربية', example: 'التسويق' },
    { key: 'type', en: 'Type', ar: 'النوع', required: true, example: 'expense', aliases: ['account type'] },
    { key: 'costCentreRequired', en: 'Cost centre required', ar: 'مركز التكلفة إلزامي', example: 'no' },
  ],
  opening: [
    { key: 'code', en: 'Account code', ar: 'رمز الحساب', required: true, example: '1000', aliases: ['code', 'account', 'الحساب'] },
    { key: 'name', en: 'Account name (for reference)', ar: 'اسم الحساب (للمرجع)', example: 'Cash in bank', aliases: ['account name', 'name', 'اسم الحساب'] },
    { key: 'debit', en: 'Debit', ar: 'مدين', example: '50000.00', aliases: ['dr'] },
    { key: 'credit', en: 'Credit', ar: 'دائن', example: '0.00', aliases: ['cr'] },
    costCentreCol,
  ],
  // The unpaid invoices and bills a client arrives with, each kept as its own open document (0056).
  'open-invoices': openDoc('customer'),
  'open-bills': openDoc('supplier'),
  // The fixed asset register the client arrives with: each asset with its cost and ONE accumulated depreciation figure up to the day before go-live.
  assets: [
    { key: 'name', en: 'Asset name', ar: 'اسم الأصل', required: true, example: 'Delivery van', aliases: ['name', 'asset', 'description', 'الأصل'] },
    { key: 'nameAr', en: 'Arabic name', ar: 'الاسم بالعربية', example: 'سيارة توصيل' },
    { key: 'accountCode', en: 'Asset account code', ar: 'رمز حساب الأصل', required: true, example: '1500', aliases: ['account', 'account code', 'code', 'الحساب'] },
    { key: 'purchaseDate', en: 'Purchase date', ar: 'تاريخ الشراء', required: true, example: '2024-03-15', aliases: ['date', 'bought', 'تاريخ'] },
    { key: 'cost', en: 'Cost', ar: 'التكلفة', required: true, example: '60000.00', aliases: ['purchase price', 'original cost', 'سعر الشراء'] },
    { key: 'residualValue', en: 'Value at end of life', ar: 'القيمة في نهاية العمر', example: '5000.00', aliases: ['residual', 'residual value', 'salvage', 'scrap value'] },
    { key: 'usefulLifeMonths', en: 'Useful life (months)', ar: 'العمر الإنتاجي (بالأشهر)', required: true, example: '60', aliases: ['life', 'useful life', 'months', 'العمر'] },
    { key: 'accumulated', en: 'Accumulated depreciation to the day before go-live', ar: 'مجمع الإهلاك حتى اليوم السابق للانطلاق', required: true, example: '27500.00',
      aliases: ['accumulated depreciation', 'accumulated', 'depreciation to date', 'مجمع الإهلاك'] },
    { key: 'serialNo', en: 'Serial number', ar: 'الرقم التسلسلي', example: 'VAN-001', aliases: ['serial'] },
    { key: 'location', en: 'Location', ar: 'الموقع', example: 'Riyadh' },
    costCentreCol,
  ],
  // Two years of past documents from the old books (0120): each keeps its own number and date and is never sent to e-invoicing.
  'history-invoices': historyDocs('customer'),
  'history-bills': historyDocs('supplier'),
  'history-expenses': [
    { key: 'payee', en: 'Paid to', ar: 'المدفوع له', required: true, example: 'Riyadh Electricity Co', aliases: ['payee', 'supplier', 'vendor', 'name', 'المورد', 'الاسم'] },
    { key: 'number', en: 'Expense number', ar: 'رقم المصروف', required: true, example: 'EXP-0418', aliases: ['number', 'reference', 'voucher', 'الرقم'] },
    { key: 'issueDate', en: 'Date', ar: 'التاريخ', required: true, example: '2025-06-10', aliases: ['date', 'issue date', 'expense date'] },
    { key: 'net', en: 'Amount before VAT', ar: 'المبلغ قبل الضريبة', required: true, example: '1000.00', aliases: ['net', 'amount', 'subtotal', 'المبلغ'] },
    { key: 'vat', en: 'VAT', ar: 'ضريبة القيمة المضافة', example: '150.00', aliases: ['vat amount', 'tax', 'الضريبة'] },
    { key: 'accountCode', en: 'Expense account code', ar: 'رمز حساب المصروف', required: true, example: '5400', aliases: ['account', 'account code', 'code', 'الحساب'] },
    { key: 'paidFromCode', en: 'Paid from (bank or cash account code)', ar: 'المدفوع من (رمز حساب البنك أو الصندوق)', required: true, example: '1010', aliases: ['paid from', 'bank', 'bank account', 'bank code'] },
    costCentreCol,
  ],
  // General journals of the past (payroll, depreciation, accruals, anything not an invoice, bill or payment): one row per journal line, lines grouped by journal number.
  'history-journals': [
    { key: 'number', en: 'Journal number', ar: 'رقم القيد', required: true, example: 'JV-2025-0031', aliases: ['number', 'journal', 'voucher', 'journal no', 'الرقم'] },
    { key: 'date', en: 'Date', ar: 'التاريخ', required: true, example: '2025-09-30', aliases: ['journal date', 'entry date', 'التاريخ'] },
    { key: 'code', en: 'Account code', ar: 'رمز الحساب', required: true, example: '5200', aliases: ['account', 'account code', 'الحساب'] },
    { key: 'debit', en: 'Debit', ar: 'مدين', example: '12000.00', aliases: ['dr'] },
    { key: 'credit', en: 'Credit', ar: 'دائن', example: '0.00', aliases: ['cr'] },
    { key: 'description', en: 'Description', ar: 'البيان', example: 'September payroll', aliases: ['memo', 'narration', 'details', 'البيان'] },
    costCentreCol,
  ],
  // Bank statement lines of the past, kept for reference: nothing is posted, and they start as already reconciled.
  'history-bank': [
    { key: 'bankCode', en: 'Bank or cash account code', ar: 'رمز حساب البنك أو الصندوق', required: true, example: '1010', aliases: ['bank', 'bank account', 'account', 'account code'] },
    { key: 'date', en: 'Date', ar: 'التاريخ', required: true, example: '2025-09-12', aliases: ['transaction date', 'txn date', 'التاريخ'] },
    { key: 'description', en: 'Description', ar: 'البيان', required: true, example: 'Transfer from Gulf Steel', aliases: ['details', 'narration', 'memo', 'البيان'] },
    { key: 'reference', en: 'Reference', ar: 'المرجع', example: 'FT25255', aliases: ['ref'] },
    { key: 'amount', en: 'Amount (money in positive, out negative)', ar: 'المبلغ (الداخل موجب والخارج سالب)', required: true, example: '-1150.00', aliases: ['amount', 'المبلغ'] },
    { key: 'balance', en: 'Balance after', ar: 'الرصيد بعد العملية', example: '48850.00', aliases: ['running balance', 'balance', 'الرصيد'] },
  ],
  // The old system's trial balance at the day before go-live: kept only to be compared with, never posted.
  'reference-tb': [
    { key: 'code', en: 'Account code', ar: 'رمز الحساب', required: true, example: '1000', aliases: ['code', 'account', 'الحساب'] },
    { key: 'name', en: 'Account name (for reference)', ar: 'اسم الحساب (للمرجع)', example: 'Cash in bank', aliases: ['account name', 'name', 'اسم الحساب'] },
    { key: 'debit', en: 'Debit', ar: 'مدين', example: '50000.00', aliases: ['dr'] },
    { key: 'credit', en: 'Credit', ar: 'دائن', example: '0.00', aliases: ['cr'] },
  ],
  'history-payments': [
    { key: 'type', en: 'Receipt or payment', ar: 'قبض أو دفع', required: true, example: 'receipt', aliases: ['direction', 'kind', 'receipt/payment'] },
    { key: 'contact', en: 'Customer or supplier', ar: 'العميل أو المورد', required: true, example: 'Gulf Steel Trading', aliases: ['customer', 'supplier', 'name', 'العميل', 'المورد'] },
    { key: 'number', en: 'Receipt or payment number', ar: 'رقم السند', required: true, example: 'RCT-2025-0211', aliases: ['number', 'reference', 'voucher', 'الرقم'] },
    { key: 'date', en: 'Date', ar: 'التاريخ', required: true, example: '2025-07-02', aliases: ['payment date', 'التاريخ'] },
    { key: 'amount', en: 'Amount', ar: 'المبلغ', required: true, example: '1150.00', aliases: ['paid', 'received', 'المبلغ'] },
    { key: 'bankCode', en: 'Bank or cash account code', ar: 'رمز حساب البنك أو الصندوق', required: true, example: '1010', aliases: ['bank', 'bank account', 'account', 'account code'] },
    { key: 'documentNumber', en: 'Invoice or bill number it settles', ar: 'رقم الفاتورة التي يسددها', example: 'INV-2025-0912', aliases: ['invoice', 'bill', 'invoice number', 'bill number', 'settles', 'document number'] },
    { key: 'method', en: 'Method (bank transfer, cash, cheque, card)', ar: 'الطريقة', example: 'bank_transfer', aliases: ['payment method'] },
  ],
};
function historyDocs(who: 'customer' | 'supplier'): Column[] {
  const sales = who === 'customer';
  return [
    { key: 'contact', en: sales ? 'Customer' : 'Supplier', ar: sales ? 'العميل' : 'المورد', required: true, example: sales ? 'Gulf Steel Trading' : 'Najd Wholesale',
      aliases: ['name', 'customer', 'supplier', 'الاسم', 'العميل', 'المورد'] },
    { key: 'docType', en: sales ? 'Invoice or credit note' : 'Bill or credit', ar: sales ? 'فاتورة أو إشعار دائن' : 'فاتورة أو إشعار دائن للمورد', example: sales ? 'invoice' : 'bill', aliases: ['type', 'document type'] },
    { key: 'number', en: sales ? 'Invoice number' : 'Bill number', ar: sales ? 'رقم الفاتورة' : 'رقم فاتورة المورد', required: true, example: sales ? 'INV-2025-0912' : 'SUP-4471',
      aliases: ['number', 'invoice no', 'bill no', 'reference', 'الرقم', 'رقم المستند'] },
    { key: 'issueDate', en: 'Issue date', ar: 'تاريخ الإصدار', required: true, example: '2025-06-15', aliases: ['date', 'invoice date', 'bill date', 'التاريخ'] },
    { key: 'dueDate', en: 'Due date', ar: 'تاريخ الاستحقاق', example: '2025-07-15', aliases: ['due', 'payment due'] },
    { key: 'net', en: 'Amount before VAT', ar: 'المبلغ قبل الضريبة', required: true, example: '1000.00', aliases: ['net', 'amount', 'subtotal', 'taxable amount', 'المبلغ'] },
    { key: 'vat', en: 'VAT', ar: 'ضريبة القيمة المضافة', example: '150.00', aliases: ['vat amount', 'tax', 'الضريبة'] },
    { key: 'accountCode', en: sales ? 'Revenue account code' : 'Expense account code', ar: sales ? 'رمز حساب الإيراد' : 'رمز حساب المصروف', required: true, example: sales ? '4000' : '5400',
      aliases: ['account', 'account code', 'code', 'الحساب'] },
    { key: 'originalNumber', en: sales ? 'Original invoice number (credit notes)' : 'Original bill number (credits)', ar: 'رقم المستند الأصلي (للإشعارات)', example: '',
      aliases: ['original', 'original number', 'against', 'original invoice number', 'original bill number', 'original invoice', 'original bill'] },
    costCentreCol,
    // Optional: a document the old books had already settled arrives with its payment, so no second file is needed. Leave both empty if it was still unpaid.
    { key: 'paidDate', en: 'Paid on (leave empty if unpaid)', ar: 'تاريخ السداد (اتركه فارغاً إن لم يُسدَّد)', example: '2025-07-02', aliases: ['paid date', 'payment date', 'date paid', 'paid on', 'تاريخ السداد'] },
    { key: 'paidFromCode', en: sales ? 'Paid into (bank or cash account code)' : 'Paid from (bank or cash account code)', ar: sales ? 'سُدّدت إلى (رمز حساب البنك أو الصندوق)' : 'سُدّدت من (رمز حساب البنك أو الصندوق)', example: '1010',
      aliases: ['paid into', 'paid from', 'bank', 'bank account', 'payment account', 'cash account'] },
  ];
}
function openDoc(who: 'customer' | 'supplier'): Column[] {
  const sales = who === 'customer';
  return [
    { key: 'contact', en: sales ? 'Customer' : 'Supplier', ar: sales ? 'العميل' : 'المورد', required: true,
      example: sales ? 'Gulf Steel Trading' : 'Najd Wholesale', aliases: ['name', 'customer', 'supplier', 'الاسم', 'العميل', 'المورد'] },
    { key: 'number', en: sales ? 'Invoice number' : 'Bill number', ar: sales ? 'رقم الفاتورة' : 'رقم فاتورة المورد', required: true,
      example: sales ? 'INV-2025-0912' : 'SUP-4471', aliases: ['number', 'invoice no', 'bill no', 'reference', 'الرقم', 'رقم المستند'] },
    { key: 'issueDate', en: 'Issue date', ar: 'تاريخ الإصدار', required: true, example: '2026-01-15',
      aliases: ['date', 'invoice date', 'bill date', 'التاريخ'] },
    { key: 'dueDate', en: 'Due date', ar: 'تاريخ الاستحقاق', example: '2026-02-14', aliases: ['due', 'payment due'] },
    { key: 'amount', en: 'Amount still owed', ar: 'المبلغ المتبقي', required: true, example: '1150.00',
      aliases: ['amount', 'balance', 'outstanding', 'total', 'المبلغ', 'الرصيد'] },
  ];
}
export const ACCOUNT_TYPE_WORDS: Record<string, string> = {
  asset: 'asset', assets: 'asset', 'أصل': 'asset', 'أصول': 'asset',
  liability: 'liability', liabilities: 'liability', 'التزام': 'liability', 'التزامات': 'liability', 'خصوم': 'liability',
  equity: 'equity', 'حقوق الملكية': 'equity', 'حقوق ملكية': 'equity',
  income: 'income', revenue: 'income', 'إيراد': 'income', 'إيرادات': 'income',
  expense: 'expense', expenses: 'expense', 'مصروف': 'expense', 'مصروفات': 'expense',
};

const norm = (s: string) => s.toLowerCase().replace(/\*/g, '').replace(/[()\s_.:-]+/g, ' ').trim();
/** Western digits for numbers typed with Arabic-Indic digits. */
export const latin = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

/** The template: the header row (English, or Arabic) and one example row. Excel opens it with the right letters (UTF-8 BOM). */
/** A cell for a CSV the client will open in Excel: a value that starts like a formula (= + - @) is not left to run as one. Plain numbers and phone numbers are kept as they are. */
export function csvSafe(v: string): string {
  const x = /^[=+\-@\t\r]/.test(v) && !/^[+-]?[\d\s.,()+-]+$/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
}

export function template(kind: ImportKind, lang: 'en' | 'ar' = 'en'): string {
  const cols = COLUMNS[kind];
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `﻿${cols.map((c) => cell(`${lang === 'ar' ? c.ar : c.en}${c.required ? ' *' : ''}`)).join(',')}\n${cols.map((c) => cell(c.example)).join(',')}\n`;
}

export type DateOrder = 'dmy' | 'mdy';
export interface DateNote { order: DateOrder; ambiguous: boolean; changed: number }
const isDateKey = (k: string) => /(^|[a-z])date$/i.test(k);
const SLASHED = /^(\d{1,4})[\/.\-](\d{1,2})[\/.\-](\d{1,4})$/;
const real = (y: number, m: number, d: number) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
const iso = (y: number, m: number, d: number) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
/** Dates written as 05/06/2025 or 2025/6/5 become yyyy-mm-dd. A column that shows a first part above 12 is day-first, a second part above 12 is month-first;
 *  a column that cannot tell uses the order given (day first by default, as written in Saudi Arabia) and says so. Anything that is not a real date is left as it is, to be reported. */
export function normaliseDates(records: { line: number; values: Record<string, string> }[], order: DateOrder = 'dmy'): DateNote | null {
  let changed = 0, ambiguous = false, used: DateOrder | null = null;
  const keys = new Set(records.flatMap((r) => Object.keys(r.values)).filter(isDateKey));
  for (const key of keys) {
    const parts = records.map((r) => SLASHED.exec((r.values[key] ?? '').trim())).filter((m): m is RegExpExecArray => Boolean(m) && m![1]!.length !== 4 && m![3]!.length === 4);
    const dayFirst = parts.some((m) => +m[1]! > 12), monthFirst = parts.some((m) => +m[2]! > 12);
    const colOrder: DateOrder | null = dayFirst && !monthFirst ? 'dmy' : monthFirst && !dayFirst ? 'mdy' : dayFirst && monthFirst ? null : order;
    if (parts.length && !dayFirst && !monthFirst) ambiguous = true;
    for (const r of records) {
      const m = SLASHED.exec((r.values[key] ?? '').trim());
      if (!m) continue;
      let out: string | null = null;
      if (m[1]!.length === 4) out = real(+m[1]!, +m[2]!, +m[3]!) ? iso(+m[1]!, +m[2]!, +m[3]!) : null;
      else if (m[3]!.length === 4 && colOrder) {
        const [d, mo] = colOrder === 'dmy' ? [+m[1]!, +m[2]!] : [+m[2]!, +m[1]!];
        out = real(+m[3]!, mo, d) ? iso(+m[3]!, mo, d) : null;
      }
      if (out && out !== r.values[key]) { r.values[key] = out; changed++; if (m[1]!.length !== 4) used = colOrder; }
    }
  }
  return changed ? { order: used ?? order, ambiguous, changed } : null;
}

export interface Mapped { header: number; columns: { index: number; key: string | null; title: string }[]; missing: string[]; records: { line: number; values: Record<string, string> }[]; dates?: DateNote | null }
/** Finds the header row (the first row naming a required column) and reads every row after it. */
export function mapRows(kind: ImportKind, rows: string[][], dateOrder: DateOrder = 'dmy'): Mapped {
  const cols = COLUMNS[kind];
  const names = new Map<string, string>();
  for (const c of cols) for (const n of [c.key, c.en, c.ar, ...(c.aliases ?? [])]) if (!names.has(norm(n))) names.set(norm(n), c.key);
  const header = rows.findIndex((r) => r.some((x) => cols.filter((c) => c.required).some((c) => names.get(norm(x ?? '')) === c.key)));
  if (header < 0) return { header: -1, columns: [], missing: cols.filter((c) => c.required).map((c) => c.key), records: [] };
  const used = new Set<string>();
  const columns = rows[header]!.map((title, index) => {
    const key = names.get(norm(title ?? '')) ?? null;
    if (!key || used.has(key)) return { index, key: null, title };
    used.add(key); return { index, key, title };
  });
  const missing = cols.filter((c) => c.required && !used.has(c.key)).map((c) => c.key);
  const records = rows.slice(header + 1).map((r, i) => {
    const values: Record<string, string> = {};
    for (const c of columns) if (c.key) values[c.key] = latin(String(r[c.index] ?? '').trim());
    return { line: header + i + 2, values };
  }).filter((x) => Object.values(x.values).some((v) => v !== ''));
  return { header, columns, missing, records, dates: normaliseDates(records, dateOrder) };
}

/** An amount as written in a spreadsheet: commas, spaces, brackets for negatives; at most 2 decimals. Returns minor units. */
export function amount(raw: string): bigint | null {
  let s = raw.replace(/[\s,]/g, '').replace(/(SAR|ر\.س)/gi, '');
  if (s === '' || s === '-') return 0n;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const v = BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  return neg ? -v : v;
}
const yes = (v: string) => /^(y|yes|true|1|نعم)$/i.test(v.trim());

/** Problems a row has on its own (keys of plain-language messages). */
/** The longest a single cell may be. A real name, address or note is far shorter; anything longer is a pasted mistake or an attack on the page. */
export const MAX_CELL = 300;

export function rowProblems(kind: ImportKind, v: Record<string, string>, country: string): string[] {
  const out: string[] = [];
  if (Object.values(v).some((x) => x.length > MAX_CELL)) out.push('imp.p.tooLong');
  if (kind === 'customers' || kind === 'suppliers') {
    if (!v.name) out.push('imp.p.name');
    const c = (v.country || country).toUpperCase();
    const vat = (v.vatNumber ?? '').replace(/\s/g, '');
    if (vat && c === 'SA' && !/^3\d{13}3$/.test(vat)) out.push('imp.p.saVat');
    if (v.country && !isCountry(v.country.toUpperCase())) out.push('imp.p.country');   // a real country (multi-country, M3), not any two letters
    if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) out.push('imp.p.email');
    if (v.buildingNumber && !/^\d{4}$/.test(v.buildingNumber)) out.push('imp.p.building');
    if (v.postalCode && !/^\d{5}$/.test(v.postalCode)) out.push('imp.p.postal');
    if (v.paymentTermsDays && (!/^\d+$/.test(v.paymentTermsDays) || Number(v.paymentTermsDays) > 365)) out.push('imp.p.terms');
  } else if (kind === 'items') {
    if (!v.sku) out.push('imp.p.sku');
    if (!v.name) out.push('imp.p.name');
    if (v.salePrice && (amount(v.salePrice) === null || amount(v.salePrice)! < 0n)) out.push('imp.p.price');
    if (v.reorderLevel && !/^\d+(\.\d{1,3})?$/.test(v.reorderLevel)) out.push('imp.p.reorder');
  } else if (kind === 'accounts') {
    if (!/^[1-9]\d{3}$/.test(v.code ?? '')) out.push('imp.p.code');
    if (!v.name) out.push('imp.p.name');
    const type = ACCOUNT_TYPE_WORDS[(v.type ?? '').toLowerCase().trim()];
    if (!type) out.push('imp.p.type');
    else if (/^[1-9]\d{3}$/.test(v.code ?? '') && !({ asset: '1', liability: '2', equity: '3', income: '4', expense: '56789' } as Record<string, string>)[type]!.includes(v.code![0]!)) out.push('imp.p.codeType');
  } else if (kind === 'open-invoices' || kind === 'open-bills') {
    // An already-open document from the previous system: who it is for, its own number, its dates and what is left.
    if (!v.contact) out.push('imp.p.contact');
    if (!(v.number ?? '').trim()) out.push('imp.p.number');
    if (!DATE.test((v.issueDate ?? '').trim())) out.push('imp.p.date');
    if (v.dueDate && !DATE.test(v.dueDate.trim())) out.push('imp.p.dueDate');
    else if (v.dueDate && v.dueDate.trim() < (v.issueDate ?? '').trim()) out.push('imp.p.dueBefore');
    const a = amount(v.amount ?? '');
    if (a === null) out.push('imp.p.amount');
    else if (a <= 0n) out.push('imp.p.amountPositive');
  } else if (kind === 'history-invoices' || kind === 'history-bills' || kind === 'history-expenses') {
    const sales = kind === 'history-invoices';
    if (kind === 'history-expenses') { if (!(v.payee ?? '').trim()) out.push('imp.p.payee'); }
    else {
      if (!v.contact) out.push('imp.p.contact');
      if (v.docType && !historyType(kind, v.docType)) out.push('imp.p.docType');
      if (historyType(kind, v.docType ?? '') === (sales ? 'credit_note' : 'supplier_credit') && !(v.originalNumber ?? '').trim()) out.push('imp.p.original');
    }
    if (!(v.number ?? '').trim()) out.push('imp.p.number');
    if (!DATE.test((v.issueDate ?? '').trim())) out.push('imp.p.date');
    if (kind !== 'history-expenses' && v.dueDate && !DATE.test(v.dueDate.trim())) out.push('imp.p.dueDate');
    else if (kind !== 'history-expenses' && v.dueDate && v.dueDate.trim() < (v.issueDate ?? '').trim()) out.push('imp.p.dueBefore');
    const net = amount(v.net ?? ''), vat = amount(v.vat ?? '');
    if (net === null || vat === null) out.push('imp.p.amount');
    else if (net <= 0n) out.push('imp.p.amountPositive');
    else if (vat < 0n) out.push('imp.p.negative');
    if (!/^[1-9]\d{3}$/.test(v.accountCode ?? '')) out.push('imp.p.code');
    if (kind === 'history-expenses' && !/^[1-9]\d{3}$/.test(v.paidFromCode ?? '')) out.push('imp.p.code');
  } else if (kind === 'history-journals') {
    if (!(v.number ?? '').trim()) out.push('imp.p.number');
    if (!DATE.test((v.date ?? '').trim())) out.push('imp.p.date');
    if (!/^[1-9]\d{3}$/.test(v.code ?? '')) out.push('imp.p.code');
    const d = amount(v.debit ?? ''), c = amount(v.credit ?? '');
    if (d === null || c === null) out.push('imp.p.amount');
    else if (d < 0n || c < 0n) out.push('imp.p.negative');
    else if (d > 0n && c > 0n) out.push('imp.p.both');
    else if (d === 0n && c === 0n) out.push('imp.p.amountPositive');
  } else if (kind === 'history-bank') {
    if (!/^[1-9]\d{3}$/.test(v.bankCode ?? '')) out.push('imp.p.code');
    if (!DATE.test((v.date ?? '').trim())) out.push('imp.p.date');
    if (!(v.description ?? '').trim()) out.push('imp.p.description');
    const a = amount(v.amount ?? ''), b = v.balance ? amount(v.balance) : 0n;
    if (a === null || b === null) out.push('imp.p.amount');
    else if (a === 0n) out.push('imp.p.amountPositive');
  } else if (kind === 'history-payments') {
    if (!/^(receipt|payment)$/i.test((v.type ?? '').trim()) && !['قبض', 'دفع'].includes((v.type ?? '').trim())) out.push('imp.p.payType');
    if (!v.contact) out.push('imp.p.contact');
    if (!(v.number ?? '').trim()) out.push('imp.p.number');
    if (!DATE.test((v.date ?? '').trim())) out.push('imp.p.date');
    const a = amount(v.amount ?? '');
    if (a === null) out.push('imp.p.amount');
    else if (a <= 0n) out.push('imp.p.amountPositive');
    if (!/^[1-9]\d{3}$/.test(v.bankCode ?? '')) out.push('imp.p.code');
    if (v.method && !PAY_METHOD_WORDS.test(v.method.trim())) out.push('imp.p.method');
  } else if (kind === 'assets') {
    if (!(v.name ?? '').trim()) out.push('imp.p.name');
    if (!/^[1-9]\d{3}$/.test(v.accountCode ?? '')) out.push('imp.p.code');
    if (!DATE.test((v.purchaseDate ?? '').trim())) out.push('imp.p.date');
    const cost = amount(v.cost ?? ''), res = amount(v.residualValue ?? ''), acc = amount(v.accumulated ?? '');
    if (cost === null || res === null || acc === null) out.push('imp.p.amount');
    else {
      if (cost <= 0n) out.push('imp.p.amountPositive');
      else if (res < 0n || res >= cost) out.push('imp.p.residual');
      else if (acc < 0n || acc > cost - res) out.push('imp.p.accumulated');
    }
    if (!/^\d+$/.test(v.usefulLifeMonths ?? '') || Number(v.usefulLifeMonths) < 1 || Number(v.usefulLifeMonths) > 1200) out.push('imp.p.life');
  } else {
    if (!v.code) out.push('imp.p.code');
    const d = amount(v.debit ?? ''), c = amount(v.credit ?? '');
    if (d === null || c === null) out.push('imp.p.amount');
    else if (d < 0n || c < 0n) out.push('imp.p.negative');
    else if (d > 0n && c > 0n) out.push('imp.p.both');
  }
  return out;
}
const PAY_METHOD_WORDS = /^(bank[ _-]?transfer|cash|cheque|check|card|other)$/i;
/** The document type a history row means: invoice or credit note (sales), bill or credit (purchases). Blank is the ordinary one. */
export function historyType(kind: ImportKind, word: string): 'invoice' | 'credit_note' | 'bill' | 'supplier_credit' | 'expense' | null {
  const w = word.trim().toLowerCase();
  if (kind === 'history-expenses') return 'expense';
  const sales = kind === 'history-invoices';
  if (w === '' || w === (sales ? 'invoice' : 'bill') || w === 'فاتورة') return sales ? 'invoice' : 'bill';
  if (['credit note', 'credit_note', 'credit', 'cn', 'إشعار دائن'].includes(w)) return sales ? 'credit_note' : 'supplier_credit';
  return null;
}
/** The direction of a history payment row: a receipt from a customer or a payment to a supplier. */
export const paymentDirection = (word: string): 'received' | 'made' => (/^(receipt|قبض)$/i.test(word.trim()) ? 'received' : 'made');
/** A date as the import wants it: 2026-01-15. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const isYes = yes;

// ------------------------------------------------------------------ suggested fixes
// A row with a problem comes back with the change the software would make, so nobody hunts for the mistake: each suggestion is a corrected
// value for one field. A suggestion is offered only when, with it applied, the row has fewer problems and no new one, so it is never a guess
// that breaks something else. The person still clicks "Apply"; nothing is changed by itself.

const COUNTRY_NAMES: Record<string, string> = {
  'saudi arabia': 'SA', 'saudi': 'SA', 'ksa': 'SA', 'kingdom of saudi arabia': 'SA', 'السعودية': 'SA', 'المملكة العربية السعودية': 'SA',
  'united arab emirates': 'AE', 'uae': 'AE', 'الإمارات': 'AE', 'الامارات': 'AE', 'الإمارات العربية المتحدة': 'AE',
  'kuwait': 'KW', 'الكويت': 'KW', 'bahrain': 'BH', 'البحرين': 'BH', 'oman': 'OM', 'عمان': 'OM', 'سلطنة عمان': 'OM', 'qatar': 'QA', 'قطر': 'QA',
  'egypt': 'EG', 'مصر': 'EG', 'jordan': 'JO', 'الأردن': 'JO', 'india': 'IN', 'الهند': 'IN', 'pakistan': 'PK', 'باكستان': 'PK',
  'united kingdom': 'GB', 'uk': 'GB', 'united states': 'US', 'usa': 'US', 'china': 'CN', 'الصين': 'CN',
};
const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12' };
const pad = (n: string | number) => String(n).padStart(2, '0');
const validDay = (y: number, m: number, d: number) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };

/** A number as the import reads it, cleaned: no currency word, no thousands marks, Western digits, a point for the decimal. Null when it cannot be read. */
function cleanAmount(raw: string): string | null {
  let s = latin(raw).replace(/[٫]/g, '.').replace(/[٬،]/g, ',').replace(/(SAR|SR|ر\.?\s?س|﷼)/gi, '').replace(/\s+/g, '');
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');     // 1.234,50
  else s = s.replace(/,/g, '');
  if (/^\d+(\.\d+)?-$/.test(s)) s = `-${s.slice(0, -1)}`;                                       // 100-
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-');
  const m = /^\(?-?(\d+)(?:\.(\d+))?\)?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? '');
  if (frac.length > 2 && /[1-9]/.test(frac.slice(2))) return null;                             // would lose cents: not ours to round
  return `${neg ? '-' : ''}${m[1]}.${(frac + '00').slice(0, 2)}`;
}

/** A date in any common way of writing it, as 2026-01-15. Null when it is not one, or when day and month could be either way round. */
function cleanDate(raw: string): string | null {
  const s = latin(raw).trim().replace(/\s+/g, ' ');
  const monthOf = (w: string) => MONTHS[w.toLowerCase().slice(0, w.length > 3 && w.toLowerCase().startsWith('sept') ? 4 : 3)];
  const year = (t: string) => { const n = +t; return n < 100 ? 2000 + n : n; };
  let y: number, m: number, d: number, x: RegExpExecArray | null;
  if ((x = /^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/.exec(s))) { y = +x[1]!; m = +x[2]!; d = +x[3]!; }
  else if ((x = /^(\d{1,2})[ \-\/.]([A-Za-z]{3,9})[ \-\/.,]*(\d{2,4})$/.exec(s)) && monthOf(x[2]!)) { d = +x[1]!; m = +monthOf(x[2]!)!; y = year(x[3]!); }
  else if ((x = /^([A-Za-z]{3,9}) (\d{1,2}),? (\d{2,4})$/.exec(s)) && monthOf(x[1]!)) { m = +monthOf(x[1]!)!; d = +x[2]!; y = year(x[3]!); }
  else if ((x = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/.exec(s))) {
    const a = +x[1]!, b = +x[2]!; y = year(x[3]!);
    if (a > 12 && b <= 12) { d = a; m = b; } else if (b > 12 && a <= 12) { d = b; m = a; } else return null;                // 03/04/2026 is either way round: ask
  } else return null;
  return validDay(y, m, d) ? `${y}-${pad(m)}-${pad(d)}` : null;
}

const AMOUNT_KEYS = ['amount', 'net', 'vat', 'debit', 'credit', 'salePrice', 'cost', 'residualValue', 'accumulated', 'balance'];
const DATE_KEYS = ['issueDate', 'dueDate', 'purchaseDate', 'date', 'paidDate'];
const CODE_KEYS = ['code', 'accountCode', 'bankCode', 'paidFromCode'];
/** Which fields a problem is about: a suggestion is made only for these. */
const FIELDS_OF: Record<string, string[]> = {
  'imp.p.saVat': ['vatNumber'], 'imp.p.country': ['country'], 'imp.p.email': ['email'], 'imp.p.building': ['buildingNumber'], 'imp.p.postal': ['postalCode'],
  'imp.p.terms': ['paymentTermsDays'], 'imp.p.price': ['salePrice'], 'imp.p.reorder': ['reorderLevel'],
  'imp.p.code': ['code', 'accountCode', 'bankCode', 'paidFromCode'], 'imp.p.codeType': ['type', 'code'], 'imp.p.type': ['type'],
  'imp.p.date': ['issueDate', 'date', 'purchaseDate', 'paidDate'], 'imp.p.dueDate': ['dueDate'], 'imp.p.dueBefore': ['dueDate'],
  'imp.p.amount': ['amount', 'net', 'vat', 'debit', 'credit', 'cost', 'residualValue', 'accumulated', 'balance'],
  'imp.p.amountPositive': ['amount', 'net', 'debit', 'credit', 'cost'], 'imp.p.negative': ['amount', 'net', 'vat', 'debit', 'credit'],
  'imp.p.both': ['debit', 'credit'], 'imp.p.residual': ['residualValue'], 'imp.p.accumulated': ['accumulated'], 'imp.p.life': ['usefulLifeMonths'],
  'imp.p.payType': ['type'], 'imp.p.method': ['method'],
};
const TYPE_FROM_CODE: Record<string, string> = { '1': 'asset', '2': 'liability', '3': 'equity', '4': 'income', '5': 'expense', '6': 'expense', '7': 'expense', '8': 'expense', '9': 'expense' };

/** The corrections the software would make to one row, as field -> new value. Pure: nothing here touches the books. */
export function suggestFixes(kind: ImportKind, values: Record<string, string>, country: string): Record<string, string> {
  // Fixing one field can show a problem that was hidden behind it (a country written out hides the VAT number's check), so the suggestions run in
  // rounds on the corrected row. The result is never worse than the row it started from.
  let cur = { ...values };
  const total: Record<string, string> = {};
  for (let round = 0; round < 3; round++) {
    const step = suggestOnce(kind, cur, country);
    if (!Object.keys(step).length) break;
    Object.assign(total, step); cur = { ...cur, ...step };
  }
  const finalProblems = rowProblems(kind, cur, country), start = rowProblems(kind, values, country);
  for (const k of Object.keys(total)) if (total[k] === (values[k] ?? '')) delete total[k];
  return finalProblems.length > start.length || finalProblems.some((p) => !start.includes(p) && !FIELDS_OF[p]) ? {} : total;
}

function suggestOnce(kind: ImportKind, values: Record<string, string>, country: string): Record<string, string> {
  const before = rowProblems(kind, values, country);
  if (!before.length) return {};
  const cand: Record<string, string> = {};
  const put = (k: string, v: string | null) => { if (v !== null && v !== (values[k] ?? '')) cand[k] = v; };
  for (const [k, raw0] of Object.entries(values)) {
    const raw = raw0 ?? '';
    if (raw.trim() === '') continue;
    if (raw.length > MAX_CELL) put(k, raw.slice(0, MAX_CELL));
    else if (AMOUNT_KEYS.includes(k)) put(k, cleanAmount(raw));
    else if (DATE_KEYS.includes(k)) put(k, DATE.test(raw.trim()) ? null : cleanDate(raw));
    else if (k === 'vatNumber') { const d = latin(raw).replace(/\D/g, ''); put(k, /^3\d{13}3$/.test(d) ? d : null); }
    else if (k === 'email') put(k, raw.replace(/^mailto:/i, '').replace(/\s+/g, '').replace(/[.,;]+$/, '').toLowerCase());
    else if (k === 'country') put(k, isCountry(raw.trim().toUpperCase()) ? raw.trim().toUpperCase() : COUNTRY_NAMES[raw.trim().toLowerCase()] ?? null);
    else if (k === 'buildingNumber' || k === 'postalCode') put(k, latin(raw).replace(/\D/g, ''));
    else if (k === 'paymentTermsDays') { const m = /(\d{1,3})/.exec(latin(raw)); put(k, m ? m[1]! : null); }
    else if (k === 'usefulLifeMonths') {
      const t = latin(raw).toLowerCase(), m = /(\d+(?:\.\d+)?)/.exec(t);
      if (m) put(k, /(year|yr|سنة|سنوات|عام)/.test(t) ? String(Math.round(Number(m[1]) * 12)) : String(Math.round(Number(m[1]))));
    }
    else if (CODE_KEYS.includes(k)) { const m = /^\s*([1-9]\d{3})\b/.exec(latin(raw)); put(k, m ? m[1]! : null); }
    else if (k === 'type' && kind === 'history-payments') {
      const w = raw.trim().toLowerCase();
      put(k, /^(received|in|receive|incoming|collection|قبض)/.test(w) ? 'receipt' : /^(paid|out|pay|outgoing|دفع)/.test(w) ? 'payment' : null);
    }
    else if (k === 'method') {
      const w = raw.trim().toLowerCase();
      put(k, /(transfer|wire|iban|bank)/.test(w) ? 'bank transfer' : /(visa|master|mada|card|مدى)/.test(w) ? 'card' : /cash|نقد/.test(w) ? 'cash' : /ch(e)?que/.test(w) ? 'cheque' : null);
    }
  }
  // An account's type from its code (1 asset ... 5-9 expense) when the type is missing or does not belong to the code.
  if (kind === 'accounts' && /^[1-9]\d{3}$/.test((cand.code ?? values.code ?? '').trim())) {
    const want = TYPE_FROM_CODE[(cand.code ?? values.code!).trim()[0]!]!;
    const have = ACCOUNT_TYPE_WORDS[(values.type ?? '').toLowerCase().trim()];
    if (have !== want) cand.type = want;
  }
  // Both sides on one line: keep the difference on the bigger side.
  if ('debit' in values || 'credit' in values) {
    const d = amount(cand.debit ?? values.debit ?? ''), c = amount(cand.credit ?? values.credit ?? '');
    if (d !== null && c !== null && d > 0n && c > 0n) {
      const diff = d > c ? d - c : c - d;
      const txt = `${diff / 100n}.${String(diff % 100n).padStart(2, '0')}`;
      cand.debit = d > c ? txt : ''; cand.credit = c > d ? txt : '';
      if (d === c) { cand.debit = ''; cand.credit = ''; }
    }
  }
  // A due date before the issue date: due on the issue date.
  const issue = (cand.issueDate ?? values.issueDate ?? '').trim(), due = (cand.dueDate ?? values.dueDate ?? '').trim();
  if (DATE.test(issue) && DATE.test(due) && due < issue) cand.dueDate = issue;
  // An asset: a residual value that is not below the cost, or more depreciation than the cost leaves, is cut to what is possible.
  if (kind === 'assets') {
    const cost = amount(cand.cost ?? values.cost ?? ''), res = amount(cand.residualValue ?? values.residualValue ?? ''), acc = amount(cand.accumulated ?? values.accumulated ?? '');
    const txt = (n: bigint) => `${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
    if (cost !== null && cost > 0n && res !== null && res >= cost) cand.residualValue = '0.00';
    const res2 = amount(cand.residualValue ?? values.residualValue ?? '');
    if (cost !== null && cost > 0n && res2 !== null && acc !== null && acc > cost - res2) cand.accumulated = txt(cost - res2);
  }
  // Only fields a problem points at are touched, and only when it helps: the row, with the suggestions applied, must have fewer problems, none of them new.
  const named = new Set(before.flatMap((p) => FIELDS_OF[p] ?? []));
  const wide = before.includes('imp.p.tooLong');
  for (const k of Object.keys(cand)) if (!wide && !named.has(k)) delete cand[k];
  // A suggestion stays when the problems that point at its field are gone once it is applied.
  const after = rowProblems(kind, { ...values, ...cand }, country);
  const kept: Record<string, string> = {};
  for (const [k, v] of Object.entries(cand)) {
    const own = before.filter((p) => (FIELDS_OF[p] ?? []).includes(k) || p === 'imp.p.tooLong');
    if (own.length && own.every((p) => !after.includes(p))) kept[k] = v;
  }
  return kept;
}

/** The fixed asset account an asset's name points at: Vehicles 1510, Computers and IT 1530, Furniture 1520, Equipment 1500. Null when the name points at none of them. */
export function assetAccountFor(name: string): string | null {
  const t = latin(name).toLowerCase();
  const has = (words: RegExp) => words.test(t);
  if (has(/\b(vehicle|car|truck|lorry|van|pickup|trailer|bus|forklift)\b|مركبة|سيارة|شاحنة|وانيت|قاطرة|مقطورة/)) return '1510';
  if (has(/\b(computer|laptop|desktop|server|printer|monitor|router|switch|tablet|ipad|iphone|phone)\b|حاسب|حاسوب|لابتوب|طابعة|سيرفر|خادم|جوال|هاتف/)) return '1530';
  if (has(/\b(furniture|desk|chair|table|cabinet|sofa|shelf|shelving|fixture|partition)\b|أثاث|مكتب|كرسي|طاولة|خزانة|رف/)) return '1520';
  if (has(/\b(machine|machinery|equipment|generator|tool|compressor|crane|drill|press|oven|fridge|freezer)\b|معدات|ماكينة|آلة|مولد|ضاغط|رافعة|ثلاجة/)) return '1500';
  return null;
}

/** The closest name in a list (same letters ignoring case, spaces and punctuation; one name inside the other; or one or two letters apart). Null when nothing is clearly closest. */
export function nearest(value: string, names: string[]): string | null {
  const key = (s: string) => latin(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const v = key(value);
  if (!v) return null;
  const keyed = names.map((n) => [n, key(n)] as const);
  const same = keyed.filter(([, k]) => k === v);
  if (same.length === 1) return same[0]![0];
  if (same.length > 1) return null;
  const inside = keyed.filter(([, k]) => k.length >= 4 && v.length >= 4 && (k.includes(v) || v.includes(k)));
  if (inside.length === 1) return inside[0]![0];
  if (inside.length > 1) return null;
  const dist = (a: string, b: string) => {
    if (Math.abs(a.length - b.length) > 2) return 99;
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0]!; row[0] = i;
      for (let j = 1; j <= b.length; j++) { const t = row[j]!; row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
    }
    return row[b.length]!;
  };
  const close = keyed.map(([n, k]) => [n, dist(v, k)] as const).filter(([, d]) => d <= 2).sort((a, b) => a[1] - b[1]);
  if (close.length && v.length >= 5 && (close.length === 1 || close[0]![1] < close[1]![1])) return close[0]![0];
  return null;
}
