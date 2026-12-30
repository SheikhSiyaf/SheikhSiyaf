// Employee documents as PDFs, English and Arabic on one page: the salary certificate and the end-of-service settlement statement.
// Pure functions of their input; src/books/documentPdf.ts gathers the data from the books and the HR records.
import { PdfDoc } from './engine.js';
import { banner, cardRow, factsGrid, footer, header, shade, signatureBoxes, totalBar, topStrip, type Pair } from './design.js';
import { money, clean } from './taxDocument.js';

const hd = (a: Pair) => `${a[0]}\n${a[1]}`;
interface Brand { sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean; currency: string }
const MADE: Pair = ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'];

export const HL = {
  certTitle: ['Salary Certificate', 'شهادة راتب'] as Pair, date: ['Date', 'التاريخ'] as Pair, ref: ['Employee no.', 'الرقم الوظيفي'] as Pair, toWhom: ['To whom it may concern', 'إلى من يهمه الأمر'] as Pair,
  name: ['Name', 'الاسم'] as Pair, nationality: ['Nationality', 'الجنسية'] as Pair, idNo: ['ID / Iqama no.', 'رقم الهوية / الإقامة'] as Pair, job: ['Job title', 'المسمى الوظيفي'] as Pair, joined: ['Date of joining', 'تاريخ الالتحاق'] as Pair,
  left: ['Last day of work', 'آخر يوم عمل'] as Pair, pay: ['Monthly pay', 'الراتب الشهري'] as Pair, basic: ['Basic salary', 'الراتب الأساسي'] as Pair, housing: ['Housing allowance', 'بدل السكن'] as Pair,
  transport: ['Transport allowance', 'بدل النقل'] as Pair, other: ['Other allowances', 'بدلات أخرى'] as Pair, total: ['Total monthly pay', 'إجمالي الراتب الشهري'] as Pair, amount: ['Amount', 'المبلغ'] as Pair,
  issuedAt: ['Issued at the request of the employee, without any liability on the company.', 'صدرت بناءً على طلب الموظف دون أدنى مسؤولية على الشركة.'] as Pair, authorised: ['Authorised signatory', 'المفوَّض بالتوقيع'] as Pair, stamp: ['Company stamp', 'ختم الشركة'] as Pair,
  setTitle: ['End of Service Settlement', 'مخالصة نهاية الخدمة'] as Pair, leavingDate: ['Leaving date', 'تاريخ المغادرة'] as Pair, reason: ['Reason', 'السبب'] as Pair, service: ['Service', 'مدة الخدمة'] as Pair, days: ['days', 'يوم'] as Pair,
  item: ['Item', 'البند'] as Pair, eos: ['End of service benefit', 'مكافأة نهاية الخدمة'] as Pair, leavePay: ['Annual leave pay', 'بدل الإجازة السنوية'] as Pair, loan: ['Less: loan recovered', 'ناقصاً: قرض مسترد'] as Pair,
  advance: ['Less: salary advance recovered', 'ناقصاً: سلفة راتب مستردة'] as Pair, due: ['Amount due to the employee', 'المبلغ المستحق للموظف'] as Pair, leaveDays: ['Leave days paid', 'أيام الإجازة المدفوعة'] as Pair,
  acknowledge: ['I confirm that I have received my dues in full and have no further claim against the company.', 'أقرّ بأنني استلمت كامل مستحقاتي وليس لي أي مطالبة أخرى لدى الشركة.'] as Pair,
  employee: ['Employee', 'الموظف'] as Pair, hr: ['Human resources', 'الموارد البشرية'] as Pair, finance: ['Finance', 'المالية'] as Pair,
  reasons: { termination: ['Termination by the company', 'إنهاء من الشركة'], resignation: ['Resignation', 'استقالة'], contract_end: ['End of contract', 'انتهاء العقد'], retirement: ['Retirement', 'تقاعد'], death: ['Death', 'وفاة'], other: ['Other', 'أخرى'] } as Record<string, Pair>,
};

export interface SalaryCertificateInput extends Brand {
  issuedOn: string; addressedTo: string | null;
  employee: { name: string; nameAr: string | null; employeeNo: string | null; nationality: string | null; idNumber: string | null; jobTitle: string | null; joinDate: string; leavingDate: string | null };
  pay: { basic: string; housing: string; transport: string; other: string; total: string };
}

export async function renderSalaryCertificate(i: SalaryCertificateInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${HL.certTitle[0]} ${i.employee.name}`, author: i.sellerName, subject: HL.certTitle[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: HL.certTitle, sub: [`${HL.date[0]}: ${i.issuedOn}`, `${HL.date[1]}: ${i.issuedOn}`] });
  const e = i.employee;
  const leaving = e.leavingDate && e.leavingDate <= i.issuedOn;
  cardRow(doc, [{ title: i.addressedTo ? [`To: ${clean(i.addressedTo)}`, `إلى: ${clean(i.addressedTo)}`] : HL.toWhom,
    en: leaving
      ? `This is to certify that ${clean(e.name)} worked at ${clean(i.sellerName)} as ${clean(e.jobTitle ?? 'an employee')} from ${e.joinDate} until ${e.leavingDate}. The monthly pay at the time of leaving is shown below.`
      : `This is to certify that ${clean(e.name)} is employed at ${clean(i.sellerName)} as ${clean(e.jobTitle ?? 'an employee')} since ${e.joinDate}, and is still in service on the date of this certificate. The current monthly pay is shown below.`,
    ar: leaving
      ? `نشهد بأن ${clean(e.nameAr ?? e.name)} عمل لدى ${clean(i.sellerNameAr ?? i.sellerName)} بوظيفة ${clean(e.jobTitle ?? 'موظف')} من ${e.joinDate} حتى ${e.leavingDate}. وفيما يلي الراتب الشهري عند المغادرة.`
      : `نشهد بأن ${clean(e.nameAr ?? e.name)} يعمل لدى ${clean(i.sellerNameAr ?? i.sellerName)} بوظيفة ${clean(e.jobTitle ?? 'موظف')} منذ ${e.joinDate}، وهو على رأس عمله بتاريخ هذه الشهادة. وفيما يلي راتبه الشهري الحالي.` }], i.accent);
  factsGrid(doc, [{ label: HL.name, value: e.name }, { label: HL.ref, value: e.employeeNo ?? '—' }, { label: HL.nationality, value: e.nationality ?? '—' }, { label: HL.idNo, value: e.idNumber ?? '—' },
    { label: HL.job, value: e.jobTitle ?? '—' }, { label: HL.joined, value: e.joinDate }, ...(leaving ? [{ label: HL.left, value: e.leavingDate! }] : [])]);
  const rows: string[][] = [[`${HL.basic[0]}  ·  ${HL.basic[1]}`, money(i.pay.basic)]];
  for (const [lab, v] of [[HL.housing, i.pay.housing], [HL.transport, i.pay.transport], [HL.other, i.pay.other]] as [Pair, string][]) if (Number(v) !== 0) rows.push([`${lab[0]}  ·  ${lab[1]}`, money(v)]);
  doc.table({ x: X, w: W, dir: 'ltr', size: 9.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 6, head: hd(HL.pay) }, { frac: 2, head: hd(HL.amount), align: 'end' }], rows });
  doc.y += 10; doc.ensure(50);
  totalBar(doc, X + W - 260, 260, i.accent, HL.total, i.currency, money(i.pay.total));
  doc.y += 6;
  doc.text(`${HL.issuedAt[0]}  ${HL.issuedAt[1]}`, { x: X, y: doc.y, w: W, size: 8, color: '#5b6470' });
  doc.y += 26;
  signatureBoxes(doc, [HL.authorised, HL.stamp], i.accent);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · VAT no. ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? MADE : null });
  return doc.save();
}

export interface SettlementInput extends Brand {
  printedOn: string;
  employee: { name: string; nameAr: string | null; employeeNo: string | null; jobTitle: string | null; joinDate: string };
  leavingDate: string; reason: string; serviceDays: number; eosAmount: string; leaveDays: string; leavePay: string; loanRecovered: string; advanceRecovered: string; totalDue: string;
}

export async function renderSettlementStatement(i: SettlementInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${HL.setTitle[0]} ${i.employee.name}`, author: i.sellerName, subject: HL.setTitle[0], lang: 'en' });
  await doc.preload();
  const X = doc.margin.left, W = doc.contentW;
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: HL.setTitle, sub: [i.employee.name, i.employee.nameAr ?? i.employee.name] });
  const r = HL.reasons[i.reason] ?? HL.reasons.other!;
  const years = Math.floor(i.serviceDays / 365), months = Math.floor((i.serviceDays % 365) / 30);
  factsGrid(doc, [{ label: HL.name, value: i.employee.name }, { label: HL.ref, value: i.employee.employeeNo ?? '—' }, { label: HL.job, value: i.employee.jobTitle ?? '—' }, { label: HL.joined, value: i.employee.joinDate },
    { label: HL.leavingDate, value: i.leavingDate }, { label: HL.service, value: `${i.serviceDays} ${HL.days[0]} (${years}y ${months}m)` }, { label: HL.date, value: i.printedOn }]);
  cardRow(doc, [{ title: HL.reason, en: r[0], ar: r[1] }], i.accent);
  const rows: string[][] = [[`${HL.eos[0]}  ·  ${HL.eos[1]}`, money(i.eosAmount)], [`${HL.leavePay[0]} (${Number(i.leaveDays)} ${HL.days[0]})\n${HL.leavePay[1]}`, money(i.leavePay)]];
  if (Number(i.loanRecovered) !== 0) rows.push([`${HL.loan[0]}  ·  ${HL.loan[1]}`, `-${money(i.loanRecovered)}`]);
  if (Number(i.advanceRecovered) !== 0) rows.push([`${HL.advance[0]}  ·  ${HL.advance[1]}`, `-${money(i.advanceRecovered)}`]);
  doc.table({ x: X, w: W, dir: 'ltr', size: 9.5, headFill: shade(i.accent, 0.75), headColor: '#ffffff', zebra: '#f7f8fa',
    cols: [{ frac: 6, head: hd(HL.item) }, { frac: 2, head: hd(HL.amount), align: 'end' }], rows });
  doc.y += 10; doc.ensure(50);
  totalBar(doc, X + W - 260, 260, i.accent, HL.due, i.currency, money(i.totalDue));
  doc.y += 8;
  cardRow(doc, [{ title: ['Acknowledgement', 'إقرار'], en: HL.acknowledge[0], ar: HL.acknowledge[1] }], i.accent);
  doc.y += 6;
  signatureBoxes(doc, [HL.employee, HL.hr, HL.finance], i.accent);
  footer(doc, { left: `${i.sellerName}${i.vatNumber ? ` · VAT no. ${i.vatNumber}` : ''}`, madeWith: i.showMadeWith ? MADE : null });
  return doc.save();
}
