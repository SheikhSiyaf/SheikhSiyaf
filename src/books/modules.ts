// Industries and the optional modules they turn on. Core modules (Home, Sales, Purchases, Expenses, Bank,
// Journal, Ledger, Reports, Review) are always on. Shared by the API, the web app and the demo build.
export const INDUSTRIES = ['trading', 'retail', 'restaurant', 'hospitality', 'services', 'construction', 'manpower', 'logistics', 'manufacturing', 'other'] as const;
export type Industry = (typeof INDUSTRIES)[number];
export const OPTIONAL_MODULES = ['Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Retail', 'Portal'] as const;
export type OptionalModule = (typeof OPTIONAL_MODULES)[number];
/** Modules not for sale yet: the platform owner can switch them on for a company, but the buy panel and the website's order do not offer them, and billing does not count them. Retail (the shop counter, apart from Inventory's warehouse) is switched on by the owner until its price is decided. */
export const NOT_FOR_SALE: readonly OptionalModule[] = ['Retail'];
export const SELLABLE_MODULES = OPTIONAL_MODULES.filter((m) => !NOT_FOR_SALE.includes(m));

/** What each industry starts with. A restaurant tracks its materials in Restaurant, so Inventory is off. */
export const DEFAULT_MODULES: Record<Industry, OptionalModule[]> = {
  trading: ['Inventory', 'Assets', 'Projects', 'HRM', 'CRM'],
  retail: ['Inventory', 'Retail', 'Assets', 'HRM', 'CRM'],   // the shop counter is Retail; the warehouse behind it is Inventory
  restaurant: ['Restaurant', 'Assets', 'HRM', 'CRM'],
  hospitality: ['Rooms', 'Restaurant', 'Assets', 'HRM', 'CRM'],
  services: ['Projects', 'Assets', 'HRM', 'CRM'],
  construction: ['Inventory', 'Projects', 'Assets', 'Rentals', 'HRM'],
  manpower: ['Manpower', 'HRM', 'CRM', 'Assets'],
  logistics: ['Logistics'],   // stands alone: a company adds Assets, HRM, CRM or Inventory only if it buys them
  manufacturing: ['Inventory', 'Production', 'Assets', 'Projects', 'HRM', 'CRM'],   // Production needs Inventory (its materials and finished goods are stock items)
  other: ['Inventory', 'Assets', 'Projects', 'HRM', 'CRM'],
};

export const isIndustry = (v: unknown): v is Industry => INDUSTRIES.includes(v as Industry);
/** Keeps only known modules, in menu order. */
export const cleanModules = (v: unknown): OptionalModule[] => {
  const has = (m: string) => Array.isArray(v) && v.includes(m);
  // Production and Retail work on stock, so choosing either brings Inventory with it (the database refuses them without Inventory).
  return OPTIONAL_MODULES.filter((m) => has(m) || (m === 'Inventory' && (has('Production') || has('Retail'))));
};

/** Modules a client role sets access for (none, view or edit). Home is always shown. */
export const ROLE_MODULES = ['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'Restaurant', 'Assets', 'Rentals', 'Rooms', 'Projects', 'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Retail', 'Journal', 'Ledger', 'Ownership', 'OwnerReports', 'Reports'] as const;
export type RoleModule = (typeof ROLE_MODULES)[number];
export type AccessLevel = 'none' | 'view' | 'edit';
export const ACCESS_LEVELS: AccessLevel[] = ['none', 'view', 'edit'];
/** Access to a module from a role's permissions; null permissions = full access (no client role). */
export function accessTo(permissions: Record<string, string> | null | undefined, module: string): AccessLevel {
  if (!permissions) return 'edit';
  if (!(ROLE_MODULES as readonly string[]).includes(module)) return 'edit';   // Home and modules outside roles
  const v = permissions[module];
  return v === 'edit' || v === 'view' ? v : 'none';
}
