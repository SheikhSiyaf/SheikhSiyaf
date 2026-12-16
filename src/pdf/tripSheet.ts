// The trip sheet (Logistics step L5): what the driver carries, and what the receiver signs at delivery. English and Arabic on one page, no prices or amounts
// (the driver and the receiver have no need to see them). Pure function of its input; src/books/documentPdf.ts gathers the data.
import { PdfDoc } from './engine.js';
import { banner, cardRow, factsGrid, footer, header, partyRow, signatureBoxes, topStrip, type PartyBox } from './design.js';

type Pair = readonly [string, string];
export interface TripSheetInput {
  sellerName: string; sellerNameAr: string | null; vatNumber: string | null; accent: string; logo: { bytes: Uint8Array; kind: 'png' | 'jpg' } | null; showMadeWith: boolean;
  number: string; printedOn: string; customer: { name: string; nameAr: string | null }; customerReference: string | null; transportDocNo: string | null; international: boolean;
  pickup: string; pickupAr: string | null; delivery: string; deliveryAr: string | null; pickupAt: string | null; deliveryDue: string | null;
  cargo: string | null; weightKg: string | null; quantity: string | null; distanceKm: string | null; extraStops: number;
  vehicle: { plateNo: string; type: string | null } | null; driver: { name: string; idNumber: string | null; licenceNo: string | null; phone: string | null } | null; notes: string | null;
}
const T = {
  title: ['Trip Sheet', 'ورقة الرحلة'] as Pair,
  sub: ['Carry this sheet with the goods · not a tax invoice', 'تُحمل هذه الورقة مع البضاعة · وليست فاتورة ضريبية'] as Pair,
  job: ['Job', 'الرحلة'] as Pair, printed: ['Printed', 'تاريخ الطباعة'] as Pair, ref: ['Customer reference', 'مرجع العميل'] as Pair, tdoc: ['Transport document no.', 'رقم وثيقة النقل'] as Pair,
  intl: ['Type', 'النوع'] as Pair, intlYes: ['International transport', 'نقل دولي'] as Pair, domestic: ['Domestic transport', 'نقل محلي'] as Pair,
  customer: ['Customer', 'العميل'] as Pair, pickup: ['Pickup', 'الاستلام'] as Pair, delivery: ['Delivery', 'التسليم'] as Pair,
  cargo: ['Cargo', 'البضاعة'] as Pair, weight: ['Weight (kg)', 'الوزن (كجم)'] as Pair, qty: ['Quantity', 'الكمية'] as Pair, km: ['Distance (km)', 'المسافة (كم)'] as Pair, stops: ['Extra stops', 'محطات إضافية'] as Pair,
  vehicle: ['Vehicle', 'المركبة'] as Pair, driver: ['Driver', 'السائق'] as Pair, licence: ['Licence no.', 'رقم الرخصة'] as Pair, idn: ['Iqama / ID no.', 'رقم الإقامة / الهوية'] as Pair, phone: ['Phone', 'الجوال'] as Pair,
  pickupAt: ['Pickup time', 'وقت الاستلام'] as Pair, due: ['Deliver by', 'التسليم قبل'] as Pair, notes: ['Notes', 'ملاحظات'] as Pair,
  madeWith: ['Created with Nusuh Books', 'أُنشئ بواسطة نصوح بوكس'] as Pair,
};
const when = (iso: string | null) => (iso ? iso.replace('T', ' ').slice(0, 16) : null);

export async function renderTripSheet(i: TripSheetInput): Promise<Uint8Array> {
  const doc = await PdfDoc.create({ title: `${T.title[0]} ${i.number}`, author: i.sellerName, subject: T.title[0], lang: 'en' });
  await doc.preload();
  doc.onNewPage = (d) => { d.y = d.margin.top; };
  topStrip(doc, i.accent);
  await header(doc, { nameEn: i.sellerName, nameAr: i.sellerNameAr, logo: i.logo, accent: i.accent });
  banner(doc, { accent: i.accent, title: T.title, sub: T.sub });
  const facts: { label: Pair; value: string }[] = [{ label: T.job, value: i.number }, { label: T.printed, value: i.printedOn }, { label: T.intl, value: (i.international ? T.intlYes : T.domestic).join(' · ') }];
  if (i.customerReference) facts.push({ label: T.ref, value: i.customerReference });
  if (i.transportDocNo) facts.push({ label: T.tdoc, value: i.transportDocNo });
  factsGrid(doc, facts);
  const from: PartyBox = { title: T.pickup, name: i.pickup, nameAr: i.pickupAr, address: when(i.pickupAt) ? `${T.pickupAt[0]}: ${when(i.pickupAt)}` : null, ids: [] };
  const to: PartyBox = { title: T.delivery, name: i.delivery, nameAr: i.deliveryAr, address: when(i.deliveryDue) ? `${T.due[0]}: ${i.deliveryDue}` : null, ids: [] };
  partyRow(doc, from, to, i.accent);
  const cargoFacts: { label: Pair; value: string }[] = [{ label: T.customer, value: i.customer.nameAr ? `${i.customer.name} · ${i.customer.nameAr}` : i.customer.name }];
  if (i.cargo) cargoFacts.push({ label: T.cargo, value: i.cargo });
  if (i.weightKg) cargoFacts.push({ label: T.weight, value: i.weightKg });
  if (i.quantity) cargoFacts.push({ label: T.qty, value: i.quantity });
  if (i.distanceKm) cargoFacts.push({ label: T.km, value: i.distanceKm });
  if (i.extraStops > 0) cargoFacts.push({ label: T.stops, value: String(i.extraStops) });
  factsGrid(doc, cargoFacts);
  const crew: { label: Pair; value: string }[] = [];
  if (i.vehicle) crew.push({ label: T.vehicle, value: `${i.vehicle.plateNo}${i.vehicle.type ? ` · ${i.vehicle.type}` : ''}` });
  if (i.driver) {
    crew.push({ label: T.driver, value: i.driver.name });
    if (i.driver.idNumber) crew.push({ label: T.idn, value: i.driver.idNumber });
    if (i.driver.licenceNo) crew.push({ label: T.licence, value: i.driver.licenceNo });
    if (i.driver.phone) crew.push({ label: T.phone, value: i.driver.phone });
  }
  if (crew.length) factsGrid(doc, crew);
  cardRow(doc, [{ title: T.notes, en: i.notes }], i.accent);
  signatureBoxes(doc, [['Driver (name and signature)', 'السائق (الاسم والتوقيع)'], ['Received by (name, signature and stamp)', 'المستلم (الاسم والتوقيع والختم)']], i.accent);
  footer(doc, { left: i.sellerName, madeWith: i.showMadeWith ? T.madeWith : null });
  return doc.save();
}
