// Demo only: the teams of the demo companies. Each module has the people who really work in it, with the job title they
// would have in a company (sales, commercial, finance, operations, store keeper, counter cashier, dispatcher, ...), so a
// client can see how several users share one set of books and what each of them can and cannot do.
// The shared demo data of the server (src/db/demoData.ts) stays as it is; these are added to the browser demo only.
// Every person is fictional. The password is the same for all of them (DEMO_PASSWORD).
import type { AccessLevel } from '../../../src/books/modules.ts';

type P = Record<string, AccessLevel>;
const edit = (...m: string[]): P => Object.fromEntries(m.map((x) => [x, 'edit' as const]));
const view = (...m: string[]): P => Object.fromEntries(m.map((x) => [x, 'view' as const]));
const mix = (e: string[], v: string[]): P => ({ ...view(...v), ...edit(...e) });

export interface TeamRole {
  name: string; nameAr: string; description: string; permissions: P; canApprove: boolean;
  posMode?: boolean; canReview?: boolean; canSignOff?: boolean;
  /** Which kind of customer has this title: the accounting firm's clients, or the company that runs its own books. */
  tenants: ('firm' | 'self')[];
}

export const TEAM_ROLES: TeamRole[] = [
  { name: 'Sales representative', nameAr: 'مندوب مبيعات', description: 'Quotations, invoices and customers. Sees no purchases and no bank.', permissions: mix(['Sales', 'CRM'], ['Reports']), canApprove: false, tenants: ['firm', 'self'] },
  { name: 'Commercial manager', nameAr: 'مدير تجاري', description: 'Sales and purchases, customers and suppliers. Approves bills and credit notes.', permissions: mix(['Sales', 'Purchases', 'CRM'], ['Inventory', 'Reports']), canApprove: true, tenants: ['firm', 'self'] },
  { name: 'Purchasing officer', nameAr: 'مسؤول المشتريات', description: 'Purchase orders and supplier bills. Sees stock levels.', permissions: mix(['Purchases'], ['Inventory', 'Expenses']), canApprove: false, tenants: ['firm'] },
  { name: 'Finance controller', nameAr: 'المراقب المالي', description: 'Books, bank and reports. Approves and reviews.', permissions: mix(['Sales', 'Purchases', 'Expenses', 'Bank', 'Journal', 'Ledger'], ['Inventory', 'Retail', 'Assets', 'HRM', 'Reports']), canApprove: true, tenants: ['firm'] },
  { name: 'Operations manager', nameAr: 'مدير العمليات', description: 'Stock, projects, fleet and production. Sees purchases and reports.', permissions: mix(['Inventory', 'Projects', 'Production', 'Logistics'], ['Purchases', 'Assets', 'Reports']), canApprove: false, tenants: ['firm'] },
  { name: 'Office administrator', nameAr: 'مسؤول إداري', description: 'Staff files, leave and office expenses. No sales and no bank.', permissions: mix(['HRM', 'Expenses'], ['Assets']), canApprove: false, tenants: ['firm'] },
  { name: 'Kitchen manager', nameAr: 'مدير المطبخ', description: 'Recipes, kitchen stock and the menu. No sales figures.', permissions: mix(['Restaurant', 'Inventory'], []), canApprove: false, tenants: ['firm'] },
  { name: 'Dispatcher', nameAr: 'منسق النقل', description: 'Jobs, drivers and trips. Sees invoices, cannot raise them.', permissions: mix(['Logistics'], ['Sales']), canApprove: false, tenants: ['firm'] },
  { name: 'Workforce coordinator', nameAr: 'منسق العمالة', description: 'Contracts, workers and timesheets. Sees staff files.', permissions: mix(['Manpower'], ['HRM']), canApprove: false, tenants: ['firm'] },
  { name: 'Production manager', nameAr: 'مدير الإنتاج', description: 'Formulas, production orders and lots. Sees stock and purchases, cannot see sales or the bank.', permissions: mix(['Production', 'Inventory'], ['Purchases', 'Reports']), canApprove: false, tenants: ['firm'] },
  { name: 'Factory store keeper', nameAr: 'أمين مخزن المصنع', description: 'Receives materials, moves stock and counts it. Sees the production plan, cannot complete a run.', permissions: mix(['Inventory'], ['Production']), canApprove: false, tenants: ['firm'] },
  { name: 'Shop manager', nameAr: 'مدير المتجر', description: 'The till, the counter sales and the shop stock. Approves credit notes. Sees purchases and reports.', permissions: mix(['Retail', 'Inventory', 'Sales', 'CRM'], ['Purchases', 'Reports']), canApprove: true, tenants: ['firm'] },
  { name: 'Retail cashier', nameAr: 'كاشير التجزئة', description: 'The till only: scans or taps items, takes cash or card, prints the receipt. No warehouse, purchases or reports.', permissions: edit('Retail', 'Sales'), canApprove: false, posMode: true, tenants: ['firm'] },
  { name: 'Retail storekeeper', nameAr: 'أمين مخزن التجزئة', description: 'The till and the warehouse desk: receives goods, counts stock and sells over the counter. No reports.', permissions: edit('Inventory', 'Retail', 'Sales'), canApprove: false, posMode: true, tenants: ['firm'] },
  { name: 'Project manager', nameAr: 'مدير مشروع', description: 'Projects, site purchases and costs. Sees reports.', permissions: mix(['Projects', 'Purchases'], ['Expenses', 'Reports']), canApprove: false, tenants: ['firm'] },
];

export interface TeamUser {
  name: string; email: string; kind: 'client'; role: 'client_accountant' | 'client_viewer';
  companies: string[]; company: string; clientRole: string; tenant?: 'self'; note: string; noteAr: string;
}
const u = (name: string, email: string, company: string, key: string, clientRole: string, note: string, noteAr: string, tenant?: 'self'): TeamUser =>
  ({ name, email, kind: 'client', role: 'client_accountant', companies: [key], company, clientRole, note, noteAr, ...(tenant ? { tenant } : {}) });

const NOOR = 'Al Noor Trading', FACTORY = 'Najd Foods Factory', GARNET = 'Gulf Garnet Abrasives', SHOP = 'Al Waha Mini-Market', MARINA = 'Marina Café LLC', STAFF = 'Gulf Staffing Services', FREIGHT = 'Gulf Freight Co', ROSE = 'Desert Rose Trading';

export const TEAM_USERS: TeamUser[] = [
  // Trading company: the sales, purchasing, stock and finance chain
  u('Nasser Al Otaibi', 'nasser@alnoor.example', NOOR, 'alnoor', 'Sales representative', 'Raises quotations and invoices. Cannot see purchases, the bank or the ledger.', 'يصدر عروض الأسعار والفواتير. لا يرى المشتريات ولا البنك ولا الأستاذ.'),
  u('Dalia Haddad', 'dalia@alnoor.example', NOOR, 'alnoor', 'Commercial manager', 'Runs sales and purchasing, and approves bills and credit notes.', 'يدير المبيعات والمشتريات ويعتمد فواتير الموردين والإشعارات الدائنة.'),
  u('Fahad Al Mutlaq', 'fahad@alnoor.example', NOOR, 'alnoor', 'Purchasing officer', 'Purchase orders and supplier bills. Sees stock, cannot post sales.', 'أوامر الشراء وفواتير الموردين. يرى المخزون ولا يسجل مبيعات.'),
  u('Rana Khoury', 'rana@alnoor.example', NOOR, 'alnoor', 'Finance controller', 'Books, bank and reports. Reviews and approves.', 'الدفاتر والبنك والتقارير. يراجع ويعتمد.'),
  u('Tariq Al Suwaidi', 'tariq@alnoor.example', NOOR, 'alnoor', 'Operations manager', 'Stock, transfers and counts. Sees purchases and reports.', 'المخزون والتحويلات والجرد. يرى المشتريات والتقارير.'),
  u('Mona Al Qasimi', 'mona@alnoor.example', NOOR, 'alnoor', 'Office administrator', 'Staff files, leave and office expenses only.', 'ملفات الموظفين والإجازات ومصروفات المكتب فقط.'),
  // Café
  u('Bilal Younis', 'bilal@marinacafe.example', MARINA, 'marina', 'Kitchen manager', 'Recipes and kitchen stock. Sees no takings.', 'الوصفات ومخزون المطبخ. لا يرى المبيعات.'),
  // Manpower rental
  u('Saad Al Harbi', 'saad@gulfstaff.example', STAFF, 'gulfstaff', 'Workforce coordinator', 'Contracts, workers and timesheets. Sees staff files.', 'العقود والعمال وكشوف الدوام. يرى ملفات الموظفين.'),
  u('Hessa Al Dosari', 'hessa@gulfstaff.example', STAFF, 'gulfstaff', 'Finance controller', 'Monthly invoices to customers, payroll cost and reports.', 'الفواتير الشهرية للعملاء وتكلفة الرواتب والتقارير.'),
  // Logistics
  u('Turki Al Anazi', 'turki@gulffreight.example', FREIGHT, 'gulffreight', 'Dispatcher', 'Jobs, drivers and trips. Sees invoices, cannot raise them.', 'المهام والسائقون والرحلات. يرى الفواتير ولا يصدرها.'),
  u('Waleed Bakr', 'waleed@gulffreight.example', FREIGHT, 'gulffreight', 'Operations manager', 'Fleet, price lists and storage. Sees trip profit.', 'الأسطول وقوائم الأسعار والتخزين. يرى ربح الرحلات.'),
  u('Abeer Saleh', 'abeer@gulffreight.example', FREIGHT, 'gulffreight', 'Finance controller', 'Invoices, supplier bills and reports for the freight business.', 'الفواتير وفواتير الموردين والتقارير لنشاط الشحن.'),
  // Production
  u('Mansour Al Qahtani', 'mansour@najdfoods.example', FACTORY, 'najdfoods', 'Production manager', 'Plans and completes the runs. Sees stock and purchases, no sales and no bank.', 'يخطط ويكمل أوامر الإنتاج. يرى المخزون والمشتريات دون المبيعات والبنك.'),
  u('Fatima Al Zahrani', 'fatima@najdfoods.example', FACTORY, 'najdfoods', 'Factory store keeper', 'Receives materials and counts stock. Sees the plan, cannot complete a run.', 'يستلم المواد ويجرد المخزون. يرى الخطة ولا يكمل أمر إنتاج.'),
  u('Badr Al Ghamdi', 'badr@najdfoods.example', FACTORY, 'najdfoods', 'Operations manager', 'Stock, formulas and the production calendar. Sees purchases and reports.', 'المخزون والتركيبات وتقويم الإنتاج. يرى المشتريات والتقارير.'),
  u('Lina Al Harthi', 'lina@najdfoods.example', FACTORY, 'najdfoods', 'Finance controller', 'Costs of production, supplier bills and reports. Reviews and approves.', 'تكاليف الإنتاج وفواتير الموردين والتقارير. تراجع وتعتمد.'),
  u('Yasir Al Dossary', 'yasir@najdfoods.example', FACTORY, 'najdfoods', 'Sales representative', 'Invoices the shops that stock the jars. Cannot see costs or production.', 'يصدر فواتير المحلات التي تبيع المنتجات. لا يرى التكاليف ولا الإنتاج.'),
  // Garnet abrasives: the plant that screens one feed into several grades
  u('Abdulaziz Al Mutairi', 'abdulaziz@gulfgarnet.example', GARNET, 'gulfgarnet', 'Production manager', 'Plans the runs and completes them: one feed, several grades, the cost shared by weight. Sees stock and purchases, no sales and no bank.', 'يخطط الدفعات ويكملها: مادة واحدة وعدة درجات والتكلفة موزعة بالوزن. يرى المخزون والمشتريات ولا يرى المبيعات ولا البنك.'),
  u('Saleh Bin Dahman', 'saleh@gulfgarnet.example', GARNET, 'gulfgarnet', 'Factory store keeper', 'Receives the raw and used garnet and counts the yard. Sees the plan, cannot complete a run.', 'يستلم الجارنت الخام والمستعمل ويجرد الساحة. يرى الخطة ولا يكمل أمر إنتاج.'),
  u('Noura Al Sulaiman', 'noura@gulfgarnet.example', GARNET, 'gulfgarnet', 'Finance controller', 'Costs of the runs, the monthly production summary, supplier bills and reports. Reviews and approves.', 'تكاليف الدفعات وملخص الإنتاج الشهري وفواتير الموردين والتقارير. يراجع ويعتمد.'),
  u('Khalid Al Shehri', 'khalid@gulfgarnet.example', GARNET, 'gulfgarnet', 'Sales representative', 'Invoices the blasting and waterjet customers. Cannot see costs or production.', 'يصدر فواتير عملاء السفع والقطع بالماء. لا يرى التكاليف ولا الإنتاج.'),
  // Retail
  u('Salma Al Harbi', 'salma@alwaha.example', SHOP, 'alwaha', 'Shop manager', 'Runs the shop: the till, counter sales and stock. Approves credit notes.', 'تدير المتجر: الكاشير ومبيعات المنصة والمخزون. تعتمد الإشعارات الدائنة.'),
  u('Aisha Al Mutairi', 'aisha@alwaha.example', SHOP, 'alwaha', 'Retail cashier', 'Works the till only: sells and prints the receipt. Sees no stock, no purchases and no reports.', 'تعمل على الكاشير فقط: تبيع وتطبع الإيصال. لا ترى المخزون ولا المشتريات ولا التقارير.'),
  u('Nawaf Al Subaie', 'nawaf@alwaha.example', SHOP, 'alwaha', 'Retail storekeeper', 'Receives deliveries and counts stock, and can also serve at the till.', 'يستلم الشحنات ويجرد المخزون، ويمكنه أيضاً البيع على الكاشير.'),
  u('Lubna Al Qahtani', 'lubna@alwaha.example', SHOP, 'alwaha', 'Finance controller', 'Books, bank and reports for the shop. Reviews the takings and approves.', 'الدفاتر والبنك والتقارير للمتجر. تراجع المبيعات اليومية وتعتمد.'),
  // The company that runs its own books: the approval line (Faris and Ali send, Tamer and Noura decide)
  u('Faris Al Amri', 'faris@desertrose.example', ROSE, 'desertrose', 'Sales representative', 'Sends credit notes up the line. His request goes to Tamer, never to anyone else.', 'يرفع الإشعارات الدائنة إلى الأعلى. طلبه يذهب إلى تامر فقط.', 'self'),
  u('Tamer Nasr', 'tamer@desertrose.example', ROSE, 'desertrose', 'Commercial manager', 'Decides Faris\'s requests. His own go to Noura.', 'يقرر طلبات فارس. وطلباته تذهب إلى نورة.', 'self'),
];

/** The approval line of the self-managed company, by e-mail: who reports to whom (null = the top of the line). */
export const DEMO_LINE: Record<string, string | null> = {
  'noura@desertrose.example': null,
  'tamer@desertrose.example': 'noura@desertrose.example',
  'faris@desertrose.example': 'tamer@desertrose.example',
  'ali@desertrose.example': 'noura@desertrose.example',
};

/** One-line notes for the people who were already in the demo, so every row of the picker says what that job can do. */
export const EXTRA_NOTES: Record<string, { en: string; ar: string }> = {
  'admin@desertrose.example': { en: 'Sets the approval line under Administrator > Approvals, and every other company setting. Sees no books.', ar: 'يحدد تسلسل الاعتماد من مدير النظام > الاعتمادات، وبقية إعدادات الشركة. لا يرى الدفاتر.' },
  'ali@desertrose.example': { en: 'Sends bills and payments up the line: they go to Noura, nobody else.', ar: 'يرفع الفواتير والمدفوعات إلى الأعلى: تذهب إلى نورة فقط.' },
  'noura@desertrose.example': { en: 'The top of the line: her own requests are approved at once. Decides for Ali and Tamer, reviews and signs off the month.', ar: 'رأس التسلسل: طلباتها تُعتمد فوراً. تقرر لعلي وتامر وتراجع الشهر وتعتمده.' },
  'yousef@alnoor.example': { en: 'Store keeper: goods in and out at the warehouse counter, nothing else.', ar: 'أمين المخزن: إدخال وإخراج البضاعة عند منصة المستودع فقط.' },
  'hana@marinacafe.example': { en: 'Runs the café books: takings, supplier bills and reports.', ar: 'تدير دفاتر المقهى: المبيعات وفواتير الموردين والتقارير.' },
  'maya@marinacafe.example': { en: 'Counter cashier: takes orders at the counter, nothing else.', ar: 'كاشير المنصة: يستقبل الطلبات عند المنصة فقط.' },
  'lina@cornichehotel.example': { en: 'Runs the hotel books.', ar: 'تدير دفاتر الفندق.' },
};
