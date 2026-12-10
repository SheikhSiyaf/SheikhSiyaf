// Arabic for the roles and the support hours that ship with the software. Only the exact built-in wording is translated: a role
// description a customer wrote themselves is shown as they wrote it, and nothing stored is changed.
const DESC_AR: Record<string, string> = {
  // Platform staff roles (Owner console)
  'Full access, including staff and settings.': 'صلاحية كاملة، بما فيها الفريق والإعدادات.',
  'Billing and payments: sees and changes invoices, reviews payments.': 'الفوترة والمدفوعات: يعرض الفواتير ويعدّلها ويراجع المدفوعات.',
  'Reviews and approves payments. Cannot change settings.': 'يراجع المدفوعات ويعتمدها. لا يمكنه تغيير الإعدادات.',
  'Sees customers; manages nothing else.': 'يطّلع على العملاء ولا يدير أي شيء آخر.',
  'Answers customer chats and sees customers.': 'يردّ على محادثات العملاء ويطّلع على العملاء.',
  'Read-only view of customers, billing, payments and summaries.': 'عرض فقط للعملاء والفوترة والمدفوعات والملخصات.',
  // Client company roles (Administrator console)
  'Daily entry in every module the client has': 'الإدخال اليومي في كل وحدة لدى العميل',
  'Daily entry in every module the client has, except reports and ownership': 'الإدخال اليومي في كل وحدة لدى العميل، باستثناء التقارير والملكية',
  'Sees everything, changes nothing': 'يطّلع على كل شيء ولا يغيّر أي شيء',
  'Purchasing and stock: suppliers, purchase orders, bills, inventory, rentals and projects; prepares quotations but cannot issue invoices':
    'المشتريات والمخزون: الموردون وأوامر الشراء وفواتير الموردين والمخزون والتأجير والمشاريع؛ يُعدّ عروض الأسعار ولا يصدر فواتير',
  'The money side of every department and the finance reports; looks at payroll, stock, projects and sales leads; approves':
    'الجانب المالي لكل الأقسام والتقارير المالية؛ يطّلع على الرواتب والمخزون والمشاريع وفرص المبيعات؛ ويعتمد',
  'People: employees, attendance, leave, payroll and their documents. No sales, purchases or reports':
    'الأفراد: الموظفون والحضور والإجازات والرواتب ومستنداتهم. بلا مبيعات ولا مشتريات ولا تقارير',
  'Day-to-day entries only: stock movements, kitchen, rooms, rentals, projects. No invoices, figures, prices or reports':
    'قيود التشغيل اليومي فقط: حركة المخزون والمطبخ والغرف والتأجير والمشاريع. بلا فواتير ولا أرقام ولا أسعار ولا تقارير',
  'Sees everything including the owner reports, records ownership money, approves':
    'يطّلع على كل شيء بما فيه تقارير المالك، ويسجّل حركات أموال الملكية، ويعتمد',
  "Sees everything including the owner reports, records ownership money, approves. Does not manage users: the company's separate Administrator does that":
    'يطّلع على كل شيء بما فيه تقارير المالك، ويسجّل حركات أموال الملكية، ويعتمد. لا يدير المستخدمين: يتولى ذلك مسؤول الشركة المستقل',
  'Customers, quotations, invoices, CRM and the selling side of rooms, restaurant and rentals':
    'العملاء وعروض الأسعار والفواتير وإدارة علاقات العملاء وجانب البيع في الغرف والمطعم والتأجير',
  'Leads, deals and quotations. Cannot issue invoices and does not see stock costs':
    'فرص المبيعات والصفقات وعروض الأسعار. لا يصدر فواتير ولا يطّلع على تكلفة المخزون',
};
const NAME_AR: Record<string, string> = { Owner: 'المالك', Accountant: 'المحاسب', Reviewer: 'المراجع', HR: 'الموارد البشرية', Support: 'الدعم', Viewer: 'المشاهد' };

/** A built-in role's description in the chosen language; anything else is returned untouched. */
export const roleDescription = (lang: string, text: string): string => (lang === 'ar' ? DESC_AR[text.trim()] ?? text : text);
/** A built-in platform staff role's name in the chosen language. */
export const staffRoleName = (lang: string, name: string, builtIn: boolean): string => (lang === 'ar' && builtIn ? NAME_AR[name] ?? name : name);

/** "8:00 am to 6:00 pm" written for an Arabic reader; any other wording is returned untouched. */
export function supportHours(lang: string, hours: string): string {
  const m = /^(\d{1,2}:\d{2}) (am|pm) to (\d{1,2}:\d{2}) (am|pm)$/i.exec(hours.trim());
  if (lang !== 'ar' || !m) return hours;
  const mark = (x: string) => (x.toLowerCase() === 'am' ? 'ص' : 'م');
  return `من ${m[1]} ${mark(m[2]!)} إلى ${m[3]} ${mark(m[4]!)}`;
}
