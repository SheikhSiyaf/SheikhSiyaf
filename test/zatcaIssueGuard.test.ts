// What the issue screen tells the user before an invoice is issued (src/books/einvoiceService.ts zatcaMode): is this company's
// e-invoicing off, connected to a test environment (Sandbox or Simulation), or LIVE (a Production device is active)?
// The screen warns in the first two and asks for a confirmation in the last, because a live invoice is reported to ZATCA at once.
import { describe, it, expect, beforeAll } from 'vitest';
import { as, owner, seed, type Fixture } from './helpers.js';
import * as E from '../src/books/einvoiceService.js';

let f: Fixture;
beforeAll(async () => { f = await seed(); });
const mode = (companyId = f.a.id) => as(companyId === f.a.id ? f.a.clientAccountant : f.b.clientAccountant, (db) => E.zatcaMode(db, companyId));
const device = async (companyId: string, environment: string, status: string) => {
  const user = (await owner.query(`SELECT id FROM users WHERE kind = 'client' LIMIT 1`)).rows[0].id;
  const id = (await owner.query(
    `INSERT INTO einvoice_devices (company_id, environment, name, serial, branch, private_key_enc, csr, production_token, production_secret_enc, created_by)
     VALUES ($1,$2,'Till','s1','Main','k','c','t','s',$3) RETURNING id`, [companyId, environment, user])).rows[0].id as string;   // a new device always starts in 'compliance'
  await owner.query(`UPDATE einvoice_devices SET status = $2 WHERE id = $1`, [id, status]);
  return id;
};
const enable = (companyId: string) => owner.query(`INSERT INTO einvoice_settings (company_id, enabled) VALUES ($1, true) ON CONFLICT (company_id) DO UPDATE SET enabled = true`, [companyId]);

describe('zatcaMode', () => {
  it('off when the company does not e-invoice, or has no active device yet', async () => {
    expect(await mode()).toEqual({ mode: 'off', environment: null, sends: false });
    await enable(f.a.id);
    expect(await mode()).toEqual({ mode: 'off', environment: null, sends: false });
    await device(f.a.id, 'production', 'checks_passed');                       // a device still being set up is not connected
    expect(await mode()).toEqual({ mode: 'off', environment: null, sends: false });
  });
  it('test when the active device is on Simulation or Sandbox; live when it is on Production', async () => {
    await enable(f.b.id);
    await device(f.b.id, 'production', 'active');
    expect(await mode(f.b.id)).toEqual({ mode: 'live', environment: 'production', sends: true });
    const dev = (await owner.query(`SELECT id FROM einvoice_devices WHERE company_id = $1`, [f.b.id])).rows[0].id;
    await owner.query(`UPDATE einvoice_devices SET status = 'retired' WHERE id = $1`, [dev]);
    await device(f.b.id, 'simulation', 'active');
    expect(await mode(f.b.id)).toEqual({ mode: 'test', environment: 'simulation', sends: false });
  });
  it('a company sees only its own mode', async () => {
    expect((await mode(f.a.id)).mode).toBe('off');
    expect((await mode(f.b.id)).mode).toBe('test');
    await expect(as(f.a.clientAccountant, (db) => E.zatcaMode(db, f.b.id))).resolves.toEqual({ mode: 'off', environment: null, sends: false });   // another company's setup is not visible
  });
});
