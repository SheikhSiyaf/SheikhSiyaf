// Suggests an Arabic wording for a short line of text typed in English (an invoice line, a note). Runs offline: nothing typed ever
// leaves the app. Known trade words and phrases are translated, numbers and units are kept (or written in Arabic), and what is not
// known (a brand, a model) is spelled in Arabic letters. It is a SUGGESTION for the person to check and edit, never a final
// translation: an offline word list cannot understand a sentence.
import { transliterate } from './arabicName.js';

/** Whole phrases, longest first, so "supply and installation" is one thing and not three words. */
const PHRASES: [string, string][] = [
  ['supply and installation', 'توريد وتركيب'], ['supply and install', 'توريد وتركيب'], ['supply and delivery', 'توريد وتوصيل'],
  ['labour charges', 'أجور العمالة'], ['labor charges', 'أجور العمالة'], ['labour cost', 'تكلفة العمالة'], ['labor cost', 'تكلفة العمالة'],
  ['monthly subscription', 'اشتراك شهري'], ['annual subscription', 'اشتراك سنوي'], ['yearly subscription', 'اشتراك سنوي'],
  ['annual maintenance', 'صيانة سنوية'], ['monthly maintenance', 'صيانة شهرية'], ['consulting services', 'خدمات استشارية'],
  ['professional fees', 'أتعاب مهنية'], ['professional services', 'خدمات مهنية'], ['delivery charges', 'رسوم التوصيل'],
  ['transportation charges', 'أجور النقل'], ['transport charges', 'أجور النقل'], ['shipping charges', 'رسوم الشحن'],
  ['service charge', 'رسوم الخدمة'], ['service charges', 'رسوم الخدمة'], ['down payment', 'دفعة مقدمة'], ['advance payment', 'دفعة مقدمة'],
  ['spare parts', 'قطع غيار'], ['office rent', 'إيجار المكتب'], ['rent for', 'إيجار'], ['web design', 'تصميم مواقع'],
  ['website development', 'تطوير موقع إلكتروني'], ['mobile app', 'تطبيق جوال'], ['air ticket', 'تذكرة طيران'], ['air conditioning', 'تكييف'],
  ['site visit', 'زيارة موقع'], ['end of service', 'نهاية الخدمة'], ['value added tax', 'ضريبة القيمة المضافة'], ['per month', 'شهريًا'],
  ['per year', 'سنويًا'], ['per day', 'يوميًا'], ['per hour', 'للساعة'], ['as per', 'حسب'],
];

/** Words. The value is the Arabic; a leading "~" marks a word that follows its noun in Arabic ("steel beams" -> "عوارض حديد", "monthly fee" -> "رسوم شهرية"). */
const MOD = '~';
const WORDS: Record<string, string> = {
  // what is sold
  supply: 'توريد', installation: 'تركيب', install: 'تركيب', maintenance: 'صيانة', repair: 'إصلاح', repairs: 'إصلاحات', service: 'خدمة', services: 'خدمات',
  consulting: 'استشارات', consultancy: 'استشارات', consultation: 'استشارة', design: 'تصميم', development: 'تطوير', software: 'برمجيات',
  website: 'موقع إلكتروني', hosting: 'استضافة', domain: 'نطاق', license: 'ترخيص', licence: 'ترخيص', subscription: 'اشتراك', support: 'دعم',
  training: 'تدريب', delivery: 'توصيل', transport: 'نقل', transportation: 'نقل', freight: 'شحن', shipping: 'شحن', rent: 'إيجار', rental: 'تأجير',
  lease: 'تأجير', labour: 'عمالة', labor: 'عمالة', manpower: 'عمالة', material: 'مواد', materials: 'مواد', equipment: 'معدات', tools: 'أدوات',
  parts: 'قطع', part: 'قطعة', spare: 'غيار', inspection: 'فحص', testing: 'اختبار', cleaning: 'نظافة', security: 'أمن', catering: 'إعاشة',
  printing: 'طباعة', advertising: 'دعاية وإعلان', marketing: 'تسويق', accounting: 'محاسبة', bookkeeping: 'مسك دفاتر', audit: 'مراجعة',
  consignment: 'شحنة', cargo: 'بضائع', goods: 'بضائع', products: 'منتجات', product: 'منتج', item: 'صنف', items: 'أصناف', order: 'طلب',
  project: 'مشروع', contract: 'عقد', work: 'أعمال', works: 'أعمال', job: 'عمل', visit: 'زيارة', trip: 'رحلة', ticket: 'تذكرة', hotel: 'فندق',
  // things
  steel: `${MOD}حديد`, iron: `${MOD}حديد`, cement: 'أسمنت', concrete: 'خرسانة', sand: 'رمل', gravel: 'حصى', brick: 'طوب', bricks: 'طوب', tiles: 'بلاط',
  tile: 'بلاط', paint: 'دهان', pipe: 'ماسورة', pipes: 'مواسير', cable: 'كابل', cables: 'كابلات', wire: 'سلك', wires: 'أسلاك', door: 'باب', doors: 'أبواب',
  window: 'نافذة', windows: 'نوافذ', glass: 'زجاج', wood: 'خشب', timber: 'خشب', aluminium: `${MOD}ألمنيوم`, aluminum: `${MOD}ألمنيوم`, plastic: `${MOD}بلاستيك`,
  paper: 'ورق', beam: 'عارضة', beams: 'عوارض', bar: 'سيخ', bars: 'أسياخ', sheet: 'لوح', sheets: 'ألواح', panel: 'لوح', panels: 'ألواح', pump: 'مضخة',
  pumps: 'مضخات', valve: 'صمام', valves: 'صمامات', filter: 'فلتر', filters: 'فلاتر', oil: 'زيت', fuel: 'وقود', diesel: 'ديزل', petrol: 'بنزين', gas: 'غاز',
  battery: 'بطارية', batteries: 'بطاريات', charger: 'شاحن', tyre: 'إطار', tyres: 'إطارات', tire: 'إطار', tires: 'إطارات', engine: 'محرك', generator: 'مولد',
  laptop: 'حاسوب محمول', computer: 'حاسوب', computers: 'حواسيب', printer: 'طابعة', monitor: 'شاشة', screen: 'شاشة', keyboard: 'لوحة مفاتيح', mouse: 'فأرة',
  mobile: 'جوال', phone: 'هاتف', phones: 'هواتف', camera: 'كاميرا', cameras: 'كاميرات', server: 'خادم', network: 'شبكة', router: 'راوتر', switch: 'محوّل',
  chair: 'كرسي', chairs: 'كراسي', table: 'طاولة', tables: 'طاولات', desk: 'مكتب', desks: 'مكاتب', furniture: 'أثاث', uniform: 'زي موحد', uniforms: 'زي موحد',
  food: 'طعام', meal: 'وجبة', meals: 'وجبات', coffee: 'قهوة', tea: 'شاي', water: 'مياه', rice: 'أرز', sugar: 'سكر', flour: 'دقيق', juice: 'عصير', bread: 'خبز',
  car: 'سيارة', cars: 'سيارات', truck: 'شاحنة', trucks: 'شاحنات', van: 'حافلة صغيرة', bus: 'حافلة', driver: 'سائق', drivers: 'سائقون', worker: 'عامل',
  workers: 'عمال', technician: 'فني', engineer: 'مهندس', engineers: 'مهندسون', supervisor: 'مشرف', accountant: 'محاسب', electrician: 'كهربائي', plumber: 'سباك',
  // money and terms
  fee: 'رسوم', fees: 'رسوم', charge: 'رسوم', charges: 'رسوم', cost: 'تكلفة', price: 'سعر', commission: 'عمولة', discount: 'خصم', deposit: 'عربون',
  advance: 'دفعة مقدمة', payment: 'دفعة', balance: 'رصيد', tax: 'ضريبة', vat: 'ضريبة القيمة المضافة', penalty: 'غرامة', insurance: 'تأمين', total: 'الإجمالي',
  // describing words (they follow what they describe)
  monthly: `${MOD}شهري`, annual: `${MOD}سنوي`, yearly: `${MOD}سنوي`, weekly: `${MOD}أسبوعي`, daily: `${MOD}يومي`, quarterly: `${MOD}ربع سنوي`,
  new: `${MOD}جديد`, used: `${MOD}مستعمل`, wooden: `${MOD}خشبي`, electric: `${MOD}كهربائي`, electrical: `${MOD}كهربائي`, mechanical: `${MOD}ميكانيكي`,
  digital: `${MOD}رقمي`, local: `${MOD}محلي`, international: `${MOD}دولي`, additional: `${MOD}إضافي`, extra: `${MOD}إضافي`, urgent: `${MOD}عاجل`, standard: `${MOD}قياسي`,
  large: `${MOD}كبير`, small: `${MOD}صغير`, medium: `${MOD}متوسط`, black: `${MOD}أسود`, white: `${MOD}أبيض`, red: `${MOD}أحمر`, blue: `${MOD}أزرق`, green: `${MOD}أخضر`,
  // time
  hour: 'ساعة', hours: 'ساعات', day: 'يوم', days: 'أيام', week: 'أسبوع', weeks: 'أسابيع', month: 'شهر', months: 'أشهر', year: 'سنة', years: 'سنوات',
  january: 'يناير', february: 'فبراير', march: 'مارس', april: 'أبريل', may: 'مايو', june: 'يونيو', july: 'يوليو', august: 'أغسطس', september: 'سبتمبر',
  october: 'أكتوبر', november: 'نوفمبر', december: 'ديسمبر', jan: 'يناير', feb: 'فبراير', mar: 'مارس', apr: 'أبريل', jun: 'يونيو', jul: 'يوليو', aug: 'أغسطس',
  sep: 'سبتمبر', sept: 'سبتمبر', oct: 'أكتوبر', nov: 'نوفمبر', dec: 'ديسمبر',
  // small words
  with: 'مع', without: 'بدون', to: 'إلى', from: 'من', in: 'في', on: 'على', at: 'في', by: 'بواسطة', per: 'لكل', for: 'عن', of: '', the: '', a: '', an: '',
  and: '&', or: 'أو', including: 'شاملة', includes: 'شاملة', excluding: 'غير شاملة', each: 'للواحد', only: 'فقط', full: 'كامل', part_: '',
};

/** Units written after a number: "10mm" -> "10 مم". */
const UNITS: Record<string, string> = {
  mm: 'مم', cm: 'سم', m: 'م', km: 'كم', kg: 'كجم', g: 'جم', ton: 'طن', tons: 'طن', l: 'لتر', ltr: 'لتر', litre: 'لتر', liter: 'لتر', ml: 'مل',
  m2: 'م²', m3: 'م³', sqm: 'م²', pcs: 'قطعة', pc: 'قطعة', pieces: 'قطعة', piece: 'قطعة', set: 'طقم', sets: 'أطقم', box: 'صندوق', boxes: 'صناديق',
  carton: 'كرتون', pack: 'عبوة', packs: 'عبوات', roll: 'رولون', rolls: 'رولات', bag: 'كيس', bags: 'أكياس', bottle: 'زجاجة', bottles: 'زجاجات', unit: 'وحدة', units: 'وحدات',
};

const AND = '&';
/** Words that come first in Arabic when a noun describes them: "cleaning services" -> "خدمات نظافة", "transport fees" -> "رسوم نقل". */
const HEADS = new Set(['services', 'service', 'fees', 'fee', 'charges', 'charge', 'works', 'work', 'cost', 'costs', 'rental', 'supply']);

/** A suggested Arabic wording for a line of English text. Empty in, empty out. Numbers and units are kept. */
export function suggestArabicText(english: string): string {
  let text = ` ${english.normalize('NFKC').toLowerCase().replace(/[(),;:]/g, ' ').replace(/\s+/g, ' ').trim()} `;
  if (!text.trim()) return '';
  const phrases: string[] = [];
  for (const [en, ar] of PHRASES.slice().sort((a, b) => b[0].length - a[0].length)) {
    const at = ` ${en} `;
    while (text.includes(at)) { text = text.replace(at, ` \u0000${phrases.length}\u0000 `); phrases.push(ar); }
  }
  const out: { ar: string; mod: boolean; fn: boolean; head?: boolean }[] = [];
  for (const raw of text.trim().split(' ')) {
    const ph = /^\u0000(\d+)\u0000$/.exec(raw);
    if (ph) { out.push({ ar: phrases[Number(ph[1])]!, mod: false, fn: false }); continue; }
    const t = raw.replace(/[.]+$/, '');
    if (!t) continue;
    const nu = /^(\d+(?:[.,]\d+)?)([a-z²³0-9]+)$/.exec(t);                                   // 10mm, 25kg
    if (nu) { out.push({ ar: nu[1]!, mod: false, fn: false }); out.push({ ar: UNITS[nu[2]!] ?? transliterate(nu[2]!), mod: false, fn: false }); continue; }
    if (/^[\d.,/-]+$/.test(t)) { out.push({ ar: t, mod: false, fn: false }); continue; }          // numbers, dates, 12/05
    if (t in UNITS && out.length && /^\d/.test(out[out.length - 1]!.ar)) { out.push({ ar: UNITS[t]!, mod: false, fn: false }); continue; }
    if (t in WORDS) {
      const w = WORDS[t]!;
      if (w === '') continue;                                                                   // "of", "the": dropped
      if (w === AND) { out.push({ ar: AND, mod: false, fn: true }); continue; }
      out.push(w.startsWith(MOD) ? { ar: w.slice(1), mod: true, fn: false } : { ar: w, mod: false, head: HEADS.has(t), fn: ['with', 'without', 'to', 'from', 'in', 'on', 'at', 'by', 'per', 'for', 'or'].includes(t) });
      continue;
    }
    out.push({ ar: /^[a-z]+$/.test(t) ? transliterate(t) : t, mod: false, fn: false });          // a name or model: spelled out
  }
  // "and" joins to the next word: "supply and installation" -> "توريد وتركيب"
  const joined: { ar: string; mod: boolean; fn: boolean; head?: boolean }[] = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i]!.ar === AND) { const n = out[++i]; if (n) joined.push({ ...n, ar: `و${n.ar}` }); continue; }
    joined.push(out[i]!);
  }
  // A describing word follows what it describes in Arabic: "monthly subscription" -> "اشتراك شهري".
  for (let i = 0; i + 1 < joined.length; i++) {
    const a = joined[i]!, b = joined[i + 1]!;
    if (a.mod && !b.mod && !b.fn) { joined[i] = b; joined[i + 1] = a; i++; }
    else if (b.head && !a.head && !a.fn && !a.mod && /[\u0600-\u06FF]/.test(a.ar) && !a.ar.startsWith('و')) { joined[i] = b; joined[i + 1] = a; i++; }
  }
  return joined.map((x) => x.ar).join(' ').replace(/\s+/g, ' ').trim();
}
