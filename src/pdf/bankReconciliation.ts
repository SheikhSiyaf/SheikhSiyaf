// The bank reconciliation statement as a PDF: the books balance, less what is in the books but not yet on the bank statement, plus what is on the statement
// but not yet in the books, against the balance on the statement. Same arithmetic as the Reconcile page (bankService.reconciliation); pure function of its input.
import { PdfDoc } from './engine.js';
import { banner, factsGrid, figureBoxes, footer, header, notice, shade, topStrip, GREY, type Pair } from './design.js';
import { money, clean } from './taxDocument.js';

const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
export const BL = {
  title: ['Bank Reconciliation Statement', 'بيان تسوية البنك'] as Pair, account: ['Account', 'الحساب'] as Pair, bank: ['Bank', 'البنك'] as Pair, iban: ['IBAN', 'رقم الآيبان'] as Pair,
  currency: ['Currency', 'العملة'] as Pair, printed: ['Printed on', 'تاريخ الطباعة'] as Pair,
  booksBal: ['Balance per books', 'الرصيد حسب الدفاتر'] as Pair, statementBal: ['Balance per bank statement', 'الرصيد حسب كشف البنك'] as Pair, difference: ['Difference', 'الفرق'] as Pair,
  lessInBooks: ['Less: in the books, not yet on the statement', 'ناقصاً: في الدفاتر ولم يظهر في كشف البنك'] as Pair, addOnStatement: ['Add: on the statement, not yet in the books', 'زائداً: في كشف البنك ولم يُسجَّل في الدفاتر'] as Pair,
  adjusted: ['Adjusted books balance', 'رصيد الدفاتر بعد التسوية'] as Pair, item: ['Item', 'البند'] as Pair, amount: ['Amount', 'المبلغ'] as Pair, line: ['Date', 'التاريخ'] as Pair, desc: ['Description', 'البيان'] as Pair,
  inBooksOnly: ['In the books, not on the statement', 'في الدفاتر وليس في كشف البنك'] as Pair, onStatementOnly: ['On the statement, not in the books', 'في كشف البنك وليس في الدفاتر'] as Pair, none: ['None', 'لا يوجد'] as Pair,
  done: ['The books and the bank statement agree.', 'الدفاتر وكشف البنك متطابقان.'] as Pair, doneOpen: ['The books agree with the statement. Lines on the statement still need booking.', 'الدفاتر تطابق كشف البنك. ما زالت بنود الكشف بحاجة إلى تسجيل.'] as Pair,
  notDone: ['The books and the statement do not agree. Review the items below.', 'الدفاتر وكشف البنك غير متطابقين. راجع البنود أدناه.'] as Pair,
  noBalance: ['The statement has no balance column, so it cannot be compared.', 'كشف البنك بلا عمود الرصيد، فلا يمكن مقارنته.'] as Pair,
  asAt: ['As at', 'كما في'] as Pair, madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair, preparedBy: ['Prepared by', 'أعدّه'] as Pair, reviewedBy: ['Reviewed by', 'راجعه'] as Pair,
};

export interface BankRecInput {
  sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean;
  currency: string; printedOn: string;
  account: { name: string; nameAr: string | null; bankName: string | null; iban: string | null; code: string };
  statementDate: string; statementBalance: string | null; booksBalance: string; adjustedBooks: string | null; difference: string | null;
  inBooksOnly: { date: string; memo: string | null; amount: string }[]; onStatementOnly: { date: string; description: string; amount: string }[];
}

const toC = (v: string) => { const neg = v.startsWith('-'); const [w, f = ''] = v.replace('-', '').split('.'); const n = BigInt(w!) * 100n + BigInt((f + '00').slice(0, 2)); return neg ? -n : n; };
const cents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;

export async function renderBankReconciliation(i: BankRecInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${BL.title[0]} ${i.account.name} ${i.statementDate}`, author: i.sellerName, subject: BL.title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: BL.title, sub: [`${BL.asAt[0]} ${i.statementDate}`, `${BL.asAt[1]} ${i.statementDate}`] });
  factsGrid(doc, [{ label: BL.account, value: `${i.account.code} · ${i.account.name}` }, { label: BL.bank, value: i.account.bankName ?? '—' }, { label: BL.iban, value: i.account.iban ?? '—' }, { label: BL.currency, value: i.currency }]);
  const diff = i.difference === null ? null : toC(i.difference);
  figureBoxes(doc, [{ label: BL.booksBal, value: money(i.booksBalance) }, { label: BL.statementBal, value: i.statementBalance ? money(i.statementBalance) : '—' },
    { label: BL.difference, value: diff === null ? '—' : money(i.difference!), dark: true }], i.accent);
  const head = shade(i.accent, 0.75);
  const inB = i.inBooksOnly.reduce((t, x) => t + toC(x.amount), 0n), onS = i.onStatementOnly.reduce((t, x) => t + toC(x.amount), 0n);
  doc.table({ x: X, w: W, dir: 'ltr', size: 9, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 6, head: hd(BL.item) }, { frac: 2, head: hd(BL.amount), align: 'end' }],
    rows: [[`${BL.booksBal[0]}  ·  ${BL.booksBal[1]}`, money(i.booksBalance)],
      [`${BL.lessInBooks[0]} (${i.inBooksOnly.length})\n${BL.lessInBooks[1]}`, money(cents(-inB))],
      [`${BL.addOnStatement[0]} (${i.onStatementOnly.length})\n${BL.addOnStatement[1]}`, money(cents(onS))],
      [`${BL.adjusted[0]}  ·  ${BL.adjusted[1]}`, i.adjustedBooks ? money(i.adjustedBooks) : '—'],
      [`${BL.statementBal[0]}  ·  ${BL.statementBal[1]}`, i.statementBalance ? money(i.statementBalance) : '—'],
      [`${BL.difference[0]}  ·  ${BL.difference[1]}`, i.difference ? money(i.difference) : '—']],
    rowWeight: (_r, k) => (k === 3 || k === 5 ? 700 : 400) });
  doc.y += 10;
  const ok = diff === 0n;
  const msg = diff === null ? BL.noBalance : ok ? (i.onStatementOnly.length ? BL.doneOpen : BL.done) : BL.notDone;
  notice(doc, { en: msg[0], ar: msg[1], accent: i.accent, ...(ok ? {} : { fill: '#fdf3e0', titleColor: '#8a5a00' }) });
  const list = (title: Pair, rows: string[][]) => {
    doc.ensure(70);
    doc.line(`${title[0]} · ${title[1]}`, { x: X, y: doc.y, w: W, size: 9.5, weight: 700, color: shade(i.accent, 0.85) }); doc.y += 16;
    if (!rows.length) { doc.text(`${BL.none[0]} · ${BL.none[1]}`, { x: X, y: doc.y, w: W, size: 8.5, color: GREY }); doc.y += 16; return; }
    doc.table({ x: X, w: W, dir: 'ltr', size: 8.5, headFill: head, headColor: '#ffffff', zebra: '#f7f8fa',
      cols: [{ frac: 1.6, head: hd(BL.line) }, { frac: 5, head: hd(BL.desc) }, { frac: 1.8, head: hd(BL.amount), align: 'end' }], rows });
    doc.y += 8;
  };
  list(BL.onStatementOnly, i.onStatementOnly.map((x) => [x.date, clean(x.description), money(x.amount)]));
  list(BL.inBooksOnly, i.inBooksOnly.map((x) => [x.date, clean(x.memo ?? ''), money(x.amount)]));
  doc.ensure(60); doc.y += 14;
  const bw = (W - 20) / 2;
  for (const [k, lab] of [[0, BL.preparedBy], [1, BL.reviewedBy]] as const) {
    const bx = X + k * (bw + 20);
    doc.text(`${lab[0]} · ${lab[1]}`, { x: bx, y: doc.y, w: bw, size: 8, color: GREY });
    doc.hline(bx, doc.y + 30, bw, { color: '#9aa3ad' });
  }
  doc.y += 40;
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · VAT no. ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? BL.madeWith : null });
  return doc.save();
}
