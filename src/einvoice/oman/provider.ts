// Oman e-invoicing: the hand-off. Nusuh Books builds and checks the invoice; an accredited Fawtara service provider (a Peppol access point)
// carries it to the buyer and the Tax Authority. Every provider hides behind this one interface, so choosing or changing one is a single
// new class, and the rest of the software (settings, tracking, retry, usage count) never changes.
import { DOMParser } from '@xmldom/xmldom';
import { checkOmanInvoice, hasErrors, type Finding } from './validate.js';
import type { OmanInvoiceData } from './types.js';

export type ProviderMode = 'test' | 'sandbox' | 'production';
export type SubmitOutcome = 'accepted' | 'rejected' | 'pending' | 'unreachable';
export interface ProviderMessage { code: string; text: string; severity: 'error' | 'warning' | 'info' }
export interface SubmitRequest { companyId: string; number: string; uuid: string; type: 'invoice' | 'credit_note'; xml: string }
export interface SubmitResult { outcome: SubmitOutcome; /** The provider's own reference for the invoice, kept to ask for its status later. */ providerRef?: string; messages: ProviderMessage[]; httpStatus?: number }
export interface StatusResult { outcome: SubmitOutcome; messages: ProviderMessage[] }
export interface OmanProvider {
  readonly name: string; readonly mode: ProviderMode;
  submit(req: SubmitRequest): Promise<SubmitResult>;
  status(providerRef: string): Promise<StatusResult>;
}

/** A provider that runs on this machine: it reads back the XML, checks it, and answers like a real one would. For tests and for the demo; it never leaves the server. */
export class TestProvider implements OmanProvider {
  readonly name = 'test'; readonly mode: ProviderMode = 'test';
  private seen = new Map<string, SubmitResult>();
  /** Numbers the test provider is told to refuse, and a switch to behave as unreachable, so the retry paths can be tried. */
  constructor(private opts: { reject?: string[]; unreachable?: boolean } = {}) {}
  async submit(req: SubmitRequest): Promise<SubmitResult> {
    if (this.opts.unreachable) return { outcome: 'unreachable', messages: [{ code: 'NET', text: 'The provider could not be reached.', severity: 'error' }] };
    const dup = this.seen.get(req.uuid);
    if (dup) return { ...dup, messages: [{ code: 'DUP', text: 'This invoice UUID was already sent; the first answer is returned.', severity: 'info' }, ...dup.messages] };
    const messages: ProviderMessage[] = [];
    let doc: Document | null = null;
    try { doc = new DOMParser({ errorHandler: () => { throw new Error('not well-formed'); } }).parseFromString(req.xml, 'text/xml'); } catch { messages.push({ code: 'XML', text: 'The file is not well-formed XML.', severity: 'error' }); }
    if (doc) {
      const text = (tag: string) => doc!.getElementsByTagName(tag).item(0)?.textContent ?? '';
      if (text('cbc:CustomizationID') !== 'urn:peppol:pint:billing-1@om-1') messages.push({ code: 'CUST', text: 'The customization id is not the PINT OM one.', severity: 'error' });
      if (text('cbc:UUID') !== req.uuid) messages.push({ code: 'UUID', text: 'The UUID in the file differs from the one sent.', severity: 'error' });
    }
    if (this.opts.reject?.includes(req.number)) messages.push({ code: 'TEST', text: 'Refused on purpose by the test provider.', severity: 'error' });
    const outcome: SubmitOutcome = messages.some((m) => m.severity === 'error') ? 'rejected' : 'accepted';
    const r: SubmitResult = { outcome, providerRef: `test-${req.uuid}`, messages, httpStatus: outcome === 'accepted' ? 200 : 422 };
    this.seen.set(req.uuid, r);
    return r;
  }
  async status(providerRef: string): Promise<StatusResult> {
    const hit = [...this.seen.values()].find((r) => r.providerRef === providerRef);
    return hit ? { outcome: hit.outcome, messages: hit.messages } : { outcome: 'rejected', messages: [{ code: 'UNK', text: 'Unknown reference.', severity: 'error' }] };
  }
}

/** Check, build and hand over one invoice. Nothing leaves when the checks find an error. */
export async function sendOmanInvoice(provider: OmanProvider, companyId: string, d: OmanInvoiceData, build: (d: OmanInvoiceData) => string): Promise<{ result: SubmitResult | null; findings: Finding[] }> {
  const findings = checkOmanInvoice(d);
  if (hasErrors(findings)) return { result: null, findings };
  const result = await provider.submit({ companyId, number: d.number, uuid: d.uuid, type: d.type, xml: build(d) });
  return { result, findings };
}
