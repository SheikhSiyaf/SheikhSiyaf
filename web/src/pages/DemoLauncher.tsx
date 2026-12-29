// The first screen a client sees in the demo. Two steps, so it is easy to walk someone through:
//   1. what to look at: the owner and firm views, then every module of the software;
//   2. who to look as: the people of that choice (client accountant, viewer, store keeper, ...), one click signs in as them.
// It only lists what the demo really has: a module whose sample company is not in the demo shows as "not in the demo yet".
import { useState } from 'react';
import { Icon } from '../icons.tsx';
import { useI18n, type Key } from '../i18n.tsx';
import { toggleTheme } from '../theme.ts';
import { NusuhMark } from '../brand.tsx';

export interface DemoPerson { name: string; email: string; kind: string; role: string; company?: string; clientRole?: string; clientRoleAr?: string; note?: string; noteAr?: string }
interface Topic { id: string; icon: string; title: Key; desc: Key; emails: string[]; group: 'who' | 'module' }

const TOPICS: Topic[] = [
  { id: 'owner', icon: 'Dashboard', title: 'demo.t.owner', desc: 'demo.d.owner', emails: ['owner@nusuhbooks.example'], group: 'who' },
  { id: 'firm', icon: 'Briefcase', title: 'demo.t.firm', desc: 'demo.d.firm', emails: ['omar@firm.example', 'layla@firm.example', 'rami@firm.example'], group: 'who' },
  { id: 'firmadmin', icon: 'Security', title: 'demo.t.firmadmin', desc: 'demo.d.firmadmin', emails: ['admin@firm.example'], group: 'who' },
  { id: 'coadmin', icon: 'Building', title: 'demo.t.coadmin', desc: 'demo.d.coadmin', emails: ['admin@desertrose.example', 'ali@desertrose.example', 'noura@desertrose.example'], group: 'who' },
  { id: 'hierarchy', icon: 'Approvals', title: 'demo.t.hierarchy', desc: 'demo.d.hierarchy', emails: ['admin@desertrose.example', 'faris@desertrose.example', 'tamer@desertrose.example', 'ali@desertrose.example', 'noura@desertrose.example'], group: 'who' },
  { id: 'sales', icon: 'Sales', title: 'demo.t.sales', desc: 'demo.d.sales', emails: ['nasser@alnoor.example', 'dalia@alnoor.example', 'fahad@alnoor.example', 'rana@alnoor.example', 'sara@alnoor.example', 'faisal@alnoor.example', 'khalid@riyadhsupplies.example'], group: 'module' },
  { id: 'inventory', icon: 'Inventory', title: 'demo.t.inventory', desc: 'demo.d.inventory', emails: ['yousef@alnoor.example', 'tariq@alnoor.example', 'fahad@alnoor.example', 'sara@alnoor.example'], group: 'module' },
  { id: 'retail', icon: 'Retail', title: 'demo.t.retail', desc: 'demo.d.retail', emails: ['salma@alwaha.example', 'aisha@alwaha.example', 'nawaf@alwaha.example', 'lubna@alwaha.example', 'reema@alwaha.example', 'osama@alwaha.example'], group: 'module' },
  { id: 'restaurant', icon: 'Restaurant', title: 'demo.t.restaurant', desc: 'demo.d.restaurant', emails: ['maya@marinacafe.example', 'bilal@marinacafe.example', 'hana@marinacafe.example'], group: 'module' },
  { id: 'rooms', icon: 'Rooms', title: 'demo.t.rooms', desc: 'demo.d.rooms', emails: [], group: 'module' },
  { id: 'hrm', icon: 'HRM', title: 'demo.t.hrm', desc: 'demo.d.hrm', emails: ['mona@alnoor.example', 'rana@alnoor.example', 'sara@alnoor.example'], group: 'module' },
  { id: 'manpower', icon: 'Manpower', title: 'demo.t.manpower', desc: 'demo.d.manpower', emails: ['saad@gulfstaff.example', 'hessa@gulfstaff.example', 'reem@gulfstaff.example', 'yara@gulfstaff.example'], group: 'module' },
  { id: 'logistics', icon: 'Logistics', title: 'demo.t.logistics', desc: 'demo.d.logistics', emails: ['turki@gulffreight.example', 'waleed@gulffreight.example', 'abeer@gulffreight.example', 'majed@gulffreight.example', 'dalal@gulffreight.example'], group: 'module' },
  { id: 'crm', icon: 'CRM', title: 'demo.t.crm', desc: 'demo.d.crm', emails: ['nasser@alnoor.example', 'dalia@alnoor.example', 'sara@alnoor.example'], group: 'module' },
  { id: 'assets', icon: 'Assets', title: 'demo.t.assets', desc: 'demo.d.assets', emails: ['tariq@alnoor.example', 'rana@alnoor.example', 'sara@alnoor.example'], group: 'module' },
  { id: 'projects', icon: 'Projects', title: 'demo.t.projects', desc: 'demo.d.projects', emails: ['tariq@alnoor.example', 'sara@alnoor.example'], group: 'module' },
  { id: 'rentals', icon: 'Rentals', title: 'demo.t.rentals', desc: 'demo.d.rentals', emails: ['sara@alnoor.example'], group: 'module' },
  { id: 'production', icon: 'Production', title: 'demo.t.production', desc: 'demo.d.production', emails: ['mansour@najdfoods.example', 'fatima@najdfoods.example', 'badr@najdfoods.example', 'lina@najdfoods.example', 'yasir@najdfoods.example', 'hind@najdfoods.example', 'ziyad@najdfoods.example'], group: 'module' },
  { id: 'processing', icon: 'Production', title: 'demo.t.processing', desc: 'demo.d.processing', emails: ['abdulaziz@gulfgarnet.example', 'saleh@gulfgarnet.example', 'noura@gulfgarnet.example', 'khalid@gulfgarnet.example', 'hamad@gulfgarnet.example', 'sultan@gulfgarnet.example'], group: 'module' },
];

const initials = (n: string) => n.replace(/\(.*\)/, '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
const noteKey = (u: DemoPerson): Key => (u.clientRole ? 'demo.n.custom' : (`demo.n.${u.role}` as Key));

export function DemoLauncher({ users, busy, error, onPick, onUseForm }: { users: DemoPerson[]; busy: boolean; error?: string; onPick: (email: string) => void; onUseForm: () => void }) {
  const { t, lang, setLang, has } = useI18n();
  const [sel, setSel] = useState<string | null>(null);
  const byEmail = new Map(users.map((u) => [u.email, u]));
  const people = (tp: Topic) => tp.emails.map((e) => byEmail.get(e)).filter((u): u is DemoPerson => Boolean(u));
  const topic = TOPICS.find((x) => x.id === sel);
  const card = (tp: Topic) => {
    const ps = people(tp), off = ps.length === 0;
    return (
      <li key={tp.id}>
        <button className={`dl-card${off ? ' off' : ''}`} id={`demo-topic-${tp.id}`} disabled={off} onClick={() => setSel(tp.id)}>
          <span className="dl-ico"><Icon name={tp.icon} size={24} /></span>
          <span className="dl-ct"><b>{t(tp.title)}</b><span>{t(tp.desc)}</span></span>
          <span className="dl-foot">{off ? t('demo.soon') : <>{t('demo.people', { n: String(ps.length) })}<Icon name="ArrowRight" size={16} className="dl-go" /></>}</span>
        </button>
      </li>
    );
  };
  return (
    <div className="dl" id="demo-launcher" role="main">
      <header className="dl-hero">
        <div className="dl-bar">
          <span className="dl-brand"><NusuhMark size={38} /><b>{t('app.name')}</b></span>
          <span className="actions">
            <button className="b" onClick={() => setLang(lang === 'en' ? 'ar' : 'en')}>{t('lang.toggle')}</button>
            <button className="b" onClick={toggleTheme} aria-label={t('theme.toggle')}><Icon name="Contrast" size={18} /></button>
          </span>
        </div>
        <div className="dl-head">
          {topic
            ? <button className="dl-back" id="demo-back" onClick={() => setSel(null)}><Icon name="ArrowRight" size={16} className="dl-rev" />{t('demo.back')}</button>
            : <span className="dl-eyebrow">{t('demo.badge')}</span>}
          <h1>{topic ? t(topic.title) : t('demo.title')}</h1>
          <p>{topic ? t(topic.desc) : t('demo.sub')}</p>
        </div>
      </header>
      <section className="dl-body">
        {error && <div className="notice bad" role="alert">{error}</div>}
        {!topic ? (<>
          <h2 className="dl-h"><span>{t('demo.who')}</span><small>{t('demo.whoSub')}</small></h2>
          <ul className="dl-grid">{TOPICS.filter((x) => x.group === 'who').map(card)}</ul>
          <h2 className="dl-h"><span>{t('demo.modules')}</span><small>{t('demo.modulesSub')}</small></h2>
          <ul className="dl-grid">{TOPICS.filter((x) => x.group === 'module').map(card)}</ul>
        </>) : (<>
          <h2 className="dl-h"><span>{t('demo.pick')}</span><small>{t('demo.pickSub')}</small></h2>
          <ul className="dl-people">
            {people(topic).map((u) => (
              <li key={u.email}>
                <button className="dl-person" disabled={busy} onClick={() => onPick(u.email)}>
                  <span className="dl-av" aria-hidden="true">{initials(u.name)}</span>
                  <span className="dl-pt"><b>{u.name}</b>
                    <span className="dl-role">{(lang === 'ar' && u.clientRoleAr ? u.clientRoleAr : u.clientRole) ?? t(`role.${u.role}` as Key)}{u.company ? <> · {u.company}</> : null}</span>
                    {(lang === 'ar' ? u.noteAr : u.note) ? <span className="dl-note">{lang === 'ar' ? u.noteAr : u.note}</span> : has(noteKey(u)) && <span className="dl-note">{t(noteKey(u))}</span>}
                  </span>
                  <span className="dl-open">{t('demo.open')}<Icon name="ArrowRight" size={16} className="dl-go" /></span>
                </button>
              </li>
            ))}
          </ul>
        </>)}
        <p className="dl-foot-note"><span>{t('demo.sample')}</span> <button className="link" id="demo-use-form" onClick={onUseForm}>{t('demo.useForm')}</button></p>
      </section>
    </div>
  );
}
