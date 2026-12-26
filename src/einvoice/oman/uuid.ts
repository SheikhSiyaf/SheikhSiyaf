// Oman e-invoicing: the identifiers. PINT OM requires the invoice UUID (BTOM-002, cbc:UUID) to be a version 5, name-based
// UUID (IBR-002-OM) and the seller UUID (BTOM-004, cbc:AdditionalAccountID) to be version 4 or 5 (IBR-173-OM).
import { createHash, randomUUID } from 'node:crypto';

/** Our own fixed namespace for invoice UUIDs. The specification asks only for a name-based version 5 UUID, so the same
 *  document always yields the same UUID; which namespace to use is not stated in the part I read, so confirm it with the provider. */
export const OMAN_UUID_NAMESPACE = '6e1f0b5a-3d0a-5b2e-9c41-8a7d2f5e1c33';

export function uuidV5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  if (ns.length !== 16) throw new Error('A UUID namespace has 16 bytes');
  const h = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;   // version 5
  b[8] = (b[8]! & 0x3f) | 0x80;   // RFC 4122 variant
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
/** The invoice UUID: stable for a document, so a resend never creates a second invoice. */
export const invoiceUuid = (sellerVat: string, type: 'invoice' | 'credit_note', number: string, issueDate: string): string =>
  uuidV5(OMAN_UUID_NAMESPACE, `${sellerVat}|${type}|${number}|${issueDate}`);
/** The seller UUID: random (version 4), made once per company and then stored. */
export const newSellerUuid = (): string => randomUUID();

export const isUuidV5 = (s: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
export const isUuidV4or5 = (s: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
/** A reference to a document issued before e-invoicing began carries this UUID (section 1.6.8). */
export const LEGACY_REFERENCE_UUID = '00000000-0000-0000-0000-000000000000';
