import { describe, expect, it } from 'vitest';
import { DOMParser } from '@xmldom/xmldom';
import { fromBaisa, lineNet, round2, toBaisa, vatOn } from '../src/einvoice/oman/baisa.js';
import { calculate, normRate, toOmr } from '../src/einvoice/oman/calc.js';
import { invoiceUuid, isUuidV4or5, isUuidV5, newSellerUuid, uuidV5, OMAN_UUID_NAMESPACE } from '../src/einvoice/oman/uuid.js';
import { parseTransactionBitmap, transactionBitmap, type OmanInvoiceData } from '../src/einvoice/oman/types.js';
import { omanInvoiceXml } from '../src/einvoice/oman/ubl.js';
import { checkOmanInvoice, hasErrors } from '../src/einvoice/oman/validate.js';
import { TestProvider, sendOmanInvoice } from '../src/einvoice/oman/provider.js';

const base = (over: Partial<OmanInvoiceData> = {}): OmanInvoiceData => ({
  number: 'INV-0001', uuid: invoiceUuid('OM1234567', 'invoice', 'INV-0001', '2027-03-01'), type: 'invoice',
  issueDate: '2027-03-01', issueTime: '10:30:00', dueDate: '2027-03-31', currency: 'OMR',
  seller: { name: 'Al Noor Trading LLC', vatNumber: 'OM1234567', crNumber: '1234567', uuid: newSellerUuid(), country: 'OM', city: 'Muscat' },
  buyer: { name: 'Gulf Supplies SAOC', vatNumber: 'OM7654321', country: 'OM' },
  lines: [{ no: 1, description: 'Packing tape', quantity: '10', unit: 'C62', unitPrice: '1.250', vatCategory: 'S', vatRate: '5' }],
  transaction: { kind: 'full' }, paymentMeans: '30', ...over,
});

describe('Oman: three-decimal arithmetic', () => {
  it('reads and writes baisa exactly', () => {
    expect(toBaisa('12.5')).toBe(12500n); expect(fromBaisa(12500n)).toBe('12.500'); expect(fromBaisa(12500n, 2)).toBe('12.50'); expect(toBaisa('-0.001')).toBe(-1n);
    expect(() => toBaisa('1.0001')).toThrow();
  });
  it('rounds VAT at three decimals, half away from zero: 5% of 1.250 is 0.0625 -> 0.063', () => {
    expect(vatOn(toBaisa('1.250'), '5')).toBe(63n); expect(vatOn(toBaisa('0.047'), '5')).toBe(2n); expect(vatOn(toBaisa('0.010'), '5.00')).toBe(1n);
  });
  it('rounds to two decimals', () => { expect(round2(1234n)).toBe(1230n); expect(round2(1235n)).toBe(1240n); expect(round2(-1235n)).toBe(-1240n); });
  it('works out a line net from any number of decimals', () => {
    expect(lineNet('10', '1.250')).toBe(12500n); expect(lineNet('2.5', '0.4')).toBe(1000n); expect(lineNet('3', '0.3335')).toBe(1001n); expect(lineNet('10', '1.250', 500n)).toBe(12000n);
  });
  it('treats 5, 5.0 and 5.00 as one rate', () => { expect(normRate('5')).toBe('5.00'); expect(normRate('5.0')).toBe('5.00'); });
});

describe('Oman: totals follow section 4.3', () => {
  it('the worked Baisa Gap example: 0.050 retail -> net 0.047, VAT 0.002, total 0.049', () => {
    const t = calculate({ lines: [{ no: 1, description: 'x', quantity: '1', unit: 'C62', unitPrice: '0.047', vatCategory: 'S', vatRate: '5' }] });
    expect(t.lines[0]).toEqual({ net: 47n, vat: 2n, total: 49n });
  });
  it('line amounts keep three decimals, document amounts have two, and the pieces add up', () => {
    const t = calculate(base({ lines: [
      { no: 1, description: 'a', quantity: '3', unit: 'C62', unitPrice: '0.333', vatCategory: 'S', vatRate: '5' },
      { no: 2, description: 'b', quantity: '1', unit: 'C62', unitPrice: '2.000', vatCategory: 'Z', vatRate: '0' },
    ] }));
    expect(t.lineNetSum).toBe(2999n);                    // 0.999 + 2.000
    expect(t.netTotal % 10n).toBe(0n); expect(t.vatTotal % 10n).toBe(0n);
    expect(t.grossTotal).toBe(t.netTotal + t.vatTotal);
    expect(t.categories.map((c) => c.category).sort()).toEqual(['S', 'Z']);
    expect(t.categories.find((c) => c.category === 'Z')!.vat).toBe(0n);
  });
  it('one breakdown per rate, whatever the spelling of the rate', () => {
    const l = (r: string) => ({ no: 1, description: 'x', quantity: '1', unit: 'C62', unitPrice: '10', vatCategory: 'S' as const, vatRate: r });
    expect(calculate({ lines: [l('5'), { ...l('5.00'), no: 2 }, { ...l('5.0'), no: 3 }] }).categories).toHaveLength(1);
  });
  it('converts VAT to OMR at an exchange rate of up to seven decimals', () => { expect(toOmr(toBaisa('100.00'), '0.3845000')).toBe(toBaisa('38.45')); });
});

describe('Oman: identifiers and transaction type', () => {
  it('the invoice UUID is version 5, the same every time for a document, and different for another', () => {
    const a = invoiceUuid('OM1', 'invoice', 'A1', '2027-01-01');
    expect(isUuidV5(a)).toBe(true); expect(a).toBe(invoiceUuid('OM1', 'invoice', 'A1', '2027-01-01')); expect(a).not.toBe(invoiceUuid('OM1', 'invoice', 'A2', '2027-01-01'));
  });
  it('matches the RFC 4122 test vector for the DNS namespace', () => { expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2'); });
  it('the seller UUID is version 4 and accepted; a v1 is not', () => {
    expect(isUuidV4or5(newSellerUuid())).toBe(true); expect(isUuidV4or5('c232ab00-9414-11ec-b3c8-9f6bdeced846')).toBe(false); expect(isUuidV5(OMAN_UUID_NAMESPACE)).toBe(true);
  });
  it('the transaction type is a 20-character bitmap', () => {
    expect(transactionBitmap({ kind: 'full' })).toBe('10000000000000000000');
    expect(transactionBitmap({ kind: 'simplified', subtypes: ['eCommerce'] })).toBe('01000000000100000000');
    expect(parseTransactionBitmap('11000000000000000000')).toBeNull();
    expect(parseTransactionBitmap('00000000000000000000')).toBeNull();
    expect(parseTransactionBitmap('10100000000000000000')).toEqual({ kind: 'full', subtypes: ['selfBilled'] });
  });
});

describe('Oman: the invoice XML', () => {
  const xml = omanInvoiceXml(base());
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const t = (tag: string) => doc.getElementsByTagName(tag).item(0)?.textContent;
  it('is PINT OM, an invoice (380), with the totals worked out', () => {
    expect(t('cbc:CustomizationID')).toBe('urn:peppol:pint:billing-1@om-1'); expect(t('cbc:ProfileID')).toBe('urn:peppol:bis:billing'); expect(t('cbc:InvoiceTypeCode')).toBe('380');
    expect(t('cbc:LineExtensionAmount')).toBe('12.500'); expect(t('cbc:TaxExclusiveAmount')).toBe('12.50'); expect(t('cbc:TaxInclusiveAmount')).toBe('13.13'); expect(t('cbc:PayableAmount')).toBe('13.13');
  });
  it('writes the line VAT at three decimals and the category VAT at two', () => {
    expect(xml).toContain('<cbc:TaxAmount currencyID="OMR">0.625</cbc:TaxAmount>'); // 5% of 12.500 = 0.625
    expect(xml).toContain('<cbc:TaxAmount currencyID="OMR">0.63</cbc:TaxAmount>');
  });
  it('a credit note is a CreditNote (381) with credited quantity and the original invoice', () => {
    const c = omanInvoiceXml(base({ type: 'credit_note', number: 'CN-1', uuid: invoiceUuid('OM1234567', 'credit_note', 'CN-1', '2027-03-02'), original: { number: 'INV-0001', issueDate: '2027-03-01', uuid: base().uuid }, reason: 'Returned' }));
    expect(c).toContain('<CreditNote'); expect(c).toContain('<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>'); expect(c).toContain('cbc:CreditedQuantity'); expect(c).toContain('cac:BillingReference');
  });
  it('a foreign-currency invoice carries OMR as the tax currency and the rate', () => {
    const f = omanInvoiceXml(base({ currency: 'USD', exchangeRate: '0.3845000' }));
    expect(f).toContain('<cbc:TaxCurrencyCode>OMR</cbc:TaxCurrencyCode>'); expect(f).toContain('<cbc:CalculationRate>0.3845000</cbc:CalculationRate>');
  });
  it('escapes names so a customer called "A & B" cannot break the file', () => {
    const x = omanInvoiceXml(base({ buyer: { name: 'A & B <Co>', vatNumber: 'OM1', country: 'OM' } }));
    expect(() => new DOMParser({ errorHandler: () => { throw new Error('bad'); } }).parseFromString(x, 'text/xml')).not.toThrow(); expect(x).toContain('A &amp; B &lt;Co&gt;');
  });
});

describe('Oman: the checker says what is wrong and what to change', () => {
  const rules = (d: OmanInvoiceData) => checkOmanInvoice(d).filter((f) => f.severity === 'error').map((f) => f.rule);
  it('a good invoice has no errors', () => { expect(hasErrors(checkOmanInvoice(base()))).toBe(false); });
  it('a random invoice UUID is refused', () => { expect(rules(base({ uuid: '123e4567-e89b-42d3-a456-426614174000' }))).toContain('IBR-002-OM'); });
  it('exchange rate: needed when not OMR, forbidden when OMR, at most 7 decimals', () => {
    expect(rules(base({ currency: 'USD' }))).toContain('IBR-CUR-1'); expect(rules(base({ exchangeRate: '1' }))).toContain('IBR-CUR-3'); expect(rules(base({ currency: 'USD', exchangeRate: '0.38450001' }))).toContain('IBR-CUR-2');
  });
  it('standard VAT must be 5%', () => { expect(rules(base({ lines: [{ ...base().lines[0]!, vatRate: '15' }] }))).toContain('IBR-VAT-S'); });
  it('a full invoice needs a customer VAT or registration number; a simplified one does not', () => {
    const b = { name: 'Walk-in', country: 'OM' };
    expect(rules(base({ buyer: b }))).toContain('IBR-008'); expect(rules(base({ buyer: b, transaction: { kind: 'simplified' } }))).not.toContain('IBR-008');
  });
  it('a summary invoice needs a period inside one month', () => {
    expect(rules(base({ transaction: { kind: 'full', subtypes: ['summary'] } }))).toContain('IBR-SUM-1');
    expect(rules(base({ transaction: { kind: 'full', subtypes: ['summary'] }, period: { start: '2027-03-20', end: '2027-04-05' } }))).toContain('IBR-SUM-2');
    expect(rules(base({ transaction: { kind: 'full', subtypes: ['summary'] }, period: { start: '2027-03-01', end: '2027-03-31' } }))).not.toContain('IBR-SUM-2');
  });
  it('combinations the specification forbids, and kinds this adapter does not write yet, are refused', () => {
    expect(rules(base({ transaction: { kind: 'full', subtypes: ['summary', 'continuousSupply'] } }))).toContain('BTOM-001');
    expect(rules(base({ transaction: { kind: 'full', subtypes: ['export'] } }))).toContain('BTOM-001');
  });
  it('a credit note must name its invoice', () => { expect(rules(base({ type: 'credit_note' }))).toContain('IBR-CN-1'); });
  it('every finding says how to fix it', () => { for (const f of checkOmanInvoice(base({ buyer: null, lines: [] }))) expect(f.fix.length).toBeGreaterThan(5); });
  it('a discount larger than the line, and more prepaid than the invoice, are caught', () => {
    expect(rules(base({ lines: [{ ...base().lines[0]!, discount: 99999n }] }))).toContain('IBR-AMT-1'); expect(rules(base({ prepaid: 99990n }))).toContain('IBR-AMT-3');
  });
});

describe('Oman: handing over to a provider', () => {
  it('sends a good invoice and the test provider accepts it; sending it again does not make a second one', async () => {
    const p = new TestProvider(); const d = base();
    const a = await sendOmanInvoice(p, 'c1', d, omanInvoiceXml); expect(a.result?.outcome).toBe('accepted');
    const b = await sendOmanInvoice(p, 'c1', d, omanInvoiceXml); expect(b.result?.outcome).toBe('accepted'); expect(b.result?.messages[0]?.code).toBe('DUP');
    expect((await p.status(a.result!.providerRef!)).outcome).toBe('accepted');
  });
  it('nothing is sent when the checks find an error', async () => {
    const p = new TestProvider(); const r = await sendOmanInvoice(p, 'c1', base({ buyer: null }), omanInvoiceXml);
    expect(r.result).toBeNull(); expect(r.findings.some((f) => f.severity === 'error')).toBe(true);
  });
  it('a refusal and an unreachable provider are reported, not hidden', async () => {
    expect((await sendOmanInvoice(new TestProvider({ reject: ['INV-0001'] }), 'c1', base(), omanInvoiceXml)).result?.outcome).toBe('rejected');
    expect((await sendOmanInvoice(new TestProvider({ unreachable: true }), 'c1', base(), omanInvoiceXml)).result?.outcome).toBe('unreachable');
  });
});
