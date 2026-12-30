// Letters made on the server, English and Arabic on one page: the payment reminder to a customer. (The employee letters are in src/pdf/hrLetters.ts.)
// Pure functions of their input; src/books/documentPdf.ts gathers the data from the books.
import { PdfDoc } from './engine.js';
import { banner, cardRow, factsGrid, footer, header, partyRow, shade, signatureBoxes, topStrip, totalBar, type Pair } from './design.js';
import { money, clean } from './taxDocument.js';
import { withTaxName } from './taxName.js';

export interface LetterBrand {
  taxName?: string; sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string;
  logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean;
}
const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
const MADE: Pair = ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'];
const VAT: Pair = ['VAT no.', 'الرقم الضريبي'];

export const RL = {
  title: ['Payment Reminder', 'تذكير بالسداد'] as Pair, date: ['Date', 'التاريخ'] as Pair, account: ['Account', 'الحساب'] as Pair, currency: ['Currency', 'العملة'] as Pair, overdueCount: ['Overdue invoices', 'الفواتير المتأخرة'] as Pair,
  to: ['To', 'إلى'] as Pair, from: ['From', 'من'] as Pair, vat: VAT,
  invoice: ['Invoice', 'الفاتورة'] as Pair, due: ['Due date', 'تاريخ الاستحقاق'] as Pair, days: ['Days overdue', 'أيام التأخير'] as Pair, amount: ['Amount due', 'المبلغ المستحق'] as Pair,
  total: ['Total overdue', 'إجمالي المتأخر'] as Pair, pay: ['How to pay', 'طريقة السداد'] as Pair, thanks: ['Thank you for your business.', 'نشكركم على تعاملكم معنا.'] as Pair,
  accounts: ['Accounts receivable', 'الذمم المدينة'] as Pair, accountsSign: ['Customer acknowledgement', 'إقرار العميل'] as Pair,
};

export interface ReminderInput extends LetterBrand {
  currency: string; asOf: string; printedOn: string;
  customer: { name: string; nameAr: string | null; vatNumber: string | null };
  items: { number: string; dueDate: string | null; daysOverdue: number; amountDue: string }[];
  total: string;
  bank: { bankName: string | null; accountName: string | null; iban: string | null; swift: string | null } | null;
}

export async function renderReminderLetter(i: ReminderInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${RL.title[0]} ${i.customer.name}`, author: i.sellerName, subject: RL.title[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  const vat = withTaxName(VAT, i.taxName);
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: RL.title, sub: [`As at ${i.asOf}`, `حتى تاريخ ${i.asOf}`] });
  factsGrid(doc, [{ label: RL.date, value: i.printedOn }, { label: RL.overdueCount, value: String(i.items.length) }, { label: RL.currency, value: i.currency }]);
  partyRow(doc,
    { title: RL.to, name: i.customer.name, nameAr: i.customer.nameAr, address: null, ids: i.customer.vatNumber ? [{ label: vat, value: i.customer.vatNumber }] : [] },
    { title: RL.from, name: i.sellerName, nameAr: i.sellerNameAr, address: null, ids: i.vatNumber ? [{ label: vat, value: i.vatNumber }] : [] }, i.accent);
  cardRow(doc, [{
    title: ['Dear customer', 'عميلنا العزيز'],
    en: `Our records show that the invoices below are past their due date. We would be grateful if you could arrange payment at your earliest convenience. If you have already paid, please disregard this reminder and send us the payment details so we can match them to your account.`,
    ar: `تُظهر سجلاتنا أن الفواتير أدناه قد تجاوزت تاريخ استحقاقها. نرجو التكرم بترتيب السداد في أقرب وقت. وإن كنتم قد سددتم بالفعل، فنرجو إهمال هذا التذكير وإرسال تفاصيل الدفع لنقوم بمطابقتها مع حسابكم.`,
  }], i.accent);
  doc.table({ x: X, w: W, dir: 'ltr', size: 9, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 2.4, head: hd(RL.invoice) }, { frac: 2, head: hd(RL.due) }, { frac: 1.5, head: hd(RL.days), align: 'end' }, { frac: 2, head: hd(RL.amount), align: 'end' }],
    rows: i.items.map((o) => [o.number, o.dueDate ?? '', String(o.daysOverdue), money(o.amountDue)]) });
  doc.y += 10;
  doc.ensure(60);
  totalBar(doc, X + W - 250, 250, i.accent, RL.total, i.currency, money(i.total));
  const b = i.bank;
  if (b && (b.iban || b.bankName)) {
    const lines = [b.bankName && `Bank: ${clean(b.bankName)}`, b.accountName && `Account name: ${clean(b.accountName)}`, b.iban && `IBAN: ${b.iban}`, b.swift && `SWIFT: ${b.swift}`].filter(Boolean).join('\n');
    cardRow(doc, [{ title: RL.pay, en: lines }], i.accent);
  }
  doc.y += 4;
  doc.text(`${RL.thanks[0]}  ${RL.thanks[1]}`, { x: X, y: doc.y, w: W, size: 9, color: '#5b6470' });
  doc.y += 22;
  signatureBoxes(doc, [RL.accounts, RL.accountsSign], i.accent);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · ${vat[0]} ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? MADE : null });
  return doc.save();
}
