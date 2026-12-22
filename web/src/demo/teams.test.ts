// The demo teams (demoTeams.ts) and the approval line in the browser demo: each person sees only what their job allows, and a
// request goes only to the person above the sender (the top of the line is approved at once).
import { describe, it, expect, beforeAll } from 'vitest';
import { handle } from './mockApi.ts';

type R = { status: number; data: any };   // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (m: string, u: string, b?: unknown): R => handle(m, u, b) as R;
const signIn = (email: string) => { const r = call('POST', '/api/login', { email, password: 'demo1234' }); expect(r.status).toBe(200); };
const companyOf = (name: string): string => { const r = call('GET', '/api/me'); const c = (r.data.companies as { id: string; name: string }[]).find((x) => x.name === name); expect(c, name).toBeTruthy(); return c!.id; };
let rose = '', noor = '';

beforeAll(() => { signIn('noura@desertrose.example'); rose = companyOf('Desert Rose Trading'); signIn('nasser@alnoor.example'); noor = companyOf('Al Noor Trading'); });

describe('Demo teams: every job sees what it should', () => {
  it('a sales representative has Sales but not Purchases, the bank or the ledger', () => {
    signIn('nasser@alnoor.example');
    const acc = call('GET', `/api/companies/${noor}`).data.access.permissions as Record<string, string>;
    expect(acc.Sales).toBe('edit'); expect(acc.CRM).toBe('edit');
    expect(acc.Purchases).toBeUndefined(); expect(acc.Bank).toBeUndefined(); expect(acc.Ledger).toBeUndefined();
  });
  it('the finance controller books and approves; the dispatcher only sees invoices', () => {
    signIn('rana@alnoor.example');
    const f = call('GET', `/api/companies/${noor}`).data.access;
    expect(f.permissions.Bank).toBe('edit'); expect(f.canApprove).toBe(true);
    signIn('turki@gulffreight.example');
    const id = companyOf('Gulf Freight Co'); const d = call('GET', `/api/companies/${id}`).data.access;
    expect(d.permissions.Logistics).toBe('edit'); expect(d.permissions.Sales).toBe('view'); expect(d.permissions.Bank).toBeUndefined();
  });
  it('the demo list carries each person\'s title and a one-line note, in both languages', () => {
    const list = call('GET', '/api/demo-users').data as { email: string; clientRole?: string; clientRoleAr?: string; note?: string; noteAr?: string }[];
    const nasser = list.find((x) => x.email === 'nasser@alnoor.example')!;
    expect(nasser.clientRole).toBe('Sales representative'); expect(nasser.clientRoleAr).toBeTruthy(); expect(nasser.note).toBeTruthy(); expect(nasser.noteAr).toBeTruthy();
  });
});

describe('Demo approval line', () => {
  const pay = (contactId: string, accountId: string) => ({ contactId, accountId, amount: '500.00', date: new Date().toISOString().slice(0, 10), method: 'bank' });
  let contact = '', bank = '';
  beforeAll(() => {   // the ids are read as the finance manager: a sales representative has no access to the chart of accounts
    signIn('noura@desertrose.example');
    contact = (call('GET', `/api/companies/${rose}/contacts`).data as { id: string }[])[0]!.id;
    bank = (call('GET', `/api/companies/${rose}/chart`).data as { id: string; isBank: boolean }[]).find((a) => a.isBank)!.id;
  });
  const request = () => call('POST', `/api/companies/${rose}/approvals/payments`, pay(contact, bank));
  it('tells each person where their request goes', () => {
    signIn('faris@desertrose.example'); expect(call('GET', `/api/companies/${rose}/approvals/route`).data).toMatchObject({ hierarchy: true, placed: true, top: false, managerName: 'Tamer Nasr', blocked: false });
    signIn('noura@desertrose.example'); expect(call('GET', `/api/companies/${rose}/approvals/route`).data).toMatchObject({ top: true, managerName: null });
  });
  it('sends a request to the person above only, and approves the top of the line at once', () => {
    signIn('faris@desertrose.example'); const sent = request(); expect(sent.status).toBe(200);
    const row = (call('GET', `/api/companies/${rose}/approvals?status=open`).data as { id: string; sentTo: string | null; auto: boolean; canDecide: boolean; mine: boolean }[]).find((r) => r.id === sent.data.id)!;
    expect(row).toMatchObject({ sentTo: 'Tamer Nasr', auto: false, mine: true, canDecide: false });
    signIn('ali@desertrose.example');   // reports to Noura, not to Tamer
    expect(call('POST', `/api/approvals/${sent.data.id}/decide`, { decision: 'approved' })).toMatchObject({ status: 403, data: { key: 'err.notYourApproval' } });
    signIn('noura@desertrose.example');   // above Tamer, who is above Faris
    expect(call('POST', `/api/approvals/${sent.data.id}/decide`, { decision: 'approved' }).status).toBe(200);
    signIn('noura@desertrose.example'); const top = request();
    const topRow = (call('GET', `/api/companies/${rose}/approvals?status=open`).data as { id: string; auto: boolean; status: string; sentTo: string | null }[]).find((r) => r.id === top.data.id)!;
    expect(topRow).toMatchObject({ auto: true, status: 'approved', sentTo: null });
  });
  it('the Administrator edits the line, with the same checks as the real app', () => {
    signIn('admin@desertrose.example');
    const d = call('GET', `/api/admin/approval-hierarchy?companyId=${rose}`).data as { on: boolean; people: { userId: string; name: string }[] };
    expect(d.on).toBe(true); expect(d.people.map((p) => p.name)).toContain('Faris Al Amri');
    const [a, b] = d.people;
    expect(call('POST', '/api/admin/approval-hierarchy', { companyId: rose, rows: [{ userId: a!.userId, reportsTo: b!.userId }, { userId: b!.userId, reportsTo: a!.userId }] }))
      .toMatchObject({ status: 400, data: { key: 'err.hierarchyNoTop' } });
    expect(call('POST', '/api/admin/approval-hierarchy', { companyId: rose, rows: [{ userId: a!.userId, reportsTo: a!.userId }] })).toMatchObject({ status: 400, data: { key: 'err.hierarchySelf' } });
    expect(call('POST', '/api/admin/approval-hierarchy', { companyId: rose, rows: [{ userId: a!.userId, reportsTo: null }] }).status).toBe(200);   // a line of one
    // the others are now outside the line, so they cannot send anything until they are placed
    const out = d.people.find((p) => p.userId !== a!.userId)!;
    signIn(call('GET', `/api/admin/security`).data.find((u: { id: string }) => u.id === out.userId).email);
    expect(request()).toMatchObject({ status: 403, data: { key: 'apv.notInLine' } });
  });
});
