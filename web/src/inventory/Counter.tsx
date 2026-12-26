// The counter layout for POS users (a client role with "counter only" on): a store keeper or cashier signs in and
// lands on their counter, with no books menu. Which counters they get follows the role's modules:
// the warehouse desk (Inventory or Restaurant materials), in a restaurant the order pad, and in a shop the Retail till (its own module, db/migrations/0188).
import { useState } from 'react';
import type { CompanyBooks, Me } from '../api.ts';
import { useI18n, useLocalName } from '../i18n.tsx';
import { TopControls } from '../ui.tsx';
import { accessTo } from '../../../src/books/modules.ts';
import { FoodSale } from '../restaurant/Restaurant.tsx';
import { WarehouseDesk } from './Warehouse.tsx';
import { RetailSale } from './RetailSale.tsx';
import { Icon } from '../icons.tsx';

type Tab = 'desk' | 'orders' | 'retail';

export function Counter({ me, books, onSignOut }: { me: Me; books: CompanyBooks; path: string; onSignOut: () => void }) {
  const { t } = useI18n();
  const local = useLocalName();
  const mods = books.company.modules ?? [];
  const perms = books.access?.permissions;
  // The warehouse desk is the restaurant's materials desk when the role has that, otherwise the Inventory desk: a storekeeper with Inventory only
  // in a company that has both modules gets the Inventory desk, not a Restaurant desk they have no access to.
  const stockMod = (['Restaurant', 'Inventory'] as const).find((m) => mods.includes(m) && accessTo(perms, m) !== 'none') ?? (mods.includes('Restaurant') ? 'Restaurant' as const : 'Inventory' as const);
  const tabs: Tab[] = [];
  if (accessTo(perms, stockMod) !== 'none' && (mods.includes(stockMod))) tabs.push('desk');
  if (mods.includes('Restaurant') && accessTo(perms, 'Restaurant') !== 'none') tabs.push('orders');
  // The retail till: the Retail module with Sales (the Retail storekeeper) sells goods over the counter; it opens first, like the restaurant's order pad. It has no warehouse desk unless the title also has Inventory.
  if (mods.includes('Retail') && accessTo(perms, 'Retail') === 'edit' && accessTo(perms, 'Sales') === 'edit') tabs.push('retail');
  const [tab, setTab] = useState<Tab | undefined>(tabs.includes('orders') ? 'orders' : tabs.includes('retail') ? 'retail' : tabs[0]);
  const canPost = (m: string) => books.canPost && accessTo(perms, m) === 'edit';
  return (
    <div className="counter">
      <header className="counter-top">
        <div className="counter-who">
          <b>{local(books.company.name, books.company.nameAr ?? null)}</b>
          <span className="small mut">{me.user.name} · {local(books.access!.name, books.access!.nameAr ?? null)}</span>
        </div>
        {tabs.length > 1 && (
          <div className="chips" role="tablist" aria-label={t('wh.counters')}>
            {tabs.map((x) => (
              <button key={x} role="tab" id={`counter-${x}`} aria-selected={tab === x} className={`b ${tab === x ? 'p' : ''}`} onClick={() => setTab(x)}>
                <Icon name={x === 'orders' ? 'Restaurant' : x === 'retail' ? 'Sales' : 'Inventory'} size={16} /> {t((x === 'desk' && stockMod === 'Restaurant' ? 'wh.tab.deskRest' : `wh.tab.${x}`) as never)}
              </button>
            ))}
          </div>
        )}
        <span className="spacer" />
        <TopControls>
          <button className="b" id="counter-signout" onClick={onSignOut}>{t('signOut')}</button>
        </TopControls>
      </header>
      <main className="counter-main">
        {!tab ? (
          <div className="card"><h2>{t('wh.noCounter')}</h2><p className="mut">{t('wh.noCounterText')}</p></div>
        ) : tab === 'orders' ? (
          <FoodSale books={{ ...books, canPost: canPost('Restaurant') }} counter />
        ) : tab === 'retail' ? (
          <RetailSale books={{ ...books, canPost: canPost('Sales') }} />
        ) : (
          <WarehouseDesk key={stockMod} books={{ ...books, canPost: canPost(stockMod) }} mod={stockMod} />
        )}
      </main>
    </div>
  );
}
