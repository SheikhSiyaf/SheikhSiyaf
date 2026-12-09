-- 0142: the customer's page of an invoice states the discount.
-- document_public (the link in the email) sent the quantity, the unit price and the discounted net of each line, so with a
-- discount the printed figures did not add up (quantity x price was more than the amount shown). It now also sends each
-- line's own discount (and the percentage when one was typed), its share of the document discount, and the percentage of
-- a discount typed on the whole document. Nothing else in the function changes, and no stored data changes.

CREATE OR REPLACE FUNCTION document_public(p_token_hash text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'id', d.id, 'type', d.type, 'status', d.status, 'issuedAt', d.issued_at, 'number', d.number, 'issueDate', d.issue_date, 'dueDate', d.due_date, 'reference', d.reference, 'notes', d.notes,
    'discountPct', d.discount_pct::text, 'netTotal', d.net_total::text, 'vatTotal', d.vat_total::text, 'grossTotal', d.gross_total::text, 'amountDue', document_amount_due(d.id)::numeric(18,2)::text,
    'seller', jsonb_build_object('name', co.name, 'nameAr', co.name_ar, 'vatNumber', co.vat_number, 'crNumber', co.cr_number, 'address', co.address, 'city', co.city,
       'country', co.country, 'currency', co.currency),
    'buyer', jsonb_build_object('name', c.name, 'nameAr', c.name_ar, 'vatNumber', c.vat_number, 'address', c.address, 'city', c.city),
    -- ZATCA's QR from the cleared invoice (standard), else our own stamp's (simplified).
    'qr', (SELECT coalesce(substring(e.cleared_xml from '<cbc:ID>QR</cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)<'), e.qr)
           FROM einvoices e WHERE e.document_id = d.id ORDER BY e.created_at DESC LIMIT 1),
    'notCleared', coalesce((SELECT e.kind = 'standard' AND e.status = 'pending' FROM einvoices e WHERE e.document_id = d.id AND e.scheme = 'zatca'
                            ORDER BY e.created_at DESC LIMIT 1), false),
    'payOnline', d.type IN ('invoice', 'debit_note') AND d.status = 'issued' AND document_amount_due(d.id) > 0
       AND EXISTS (SELECT 1 FROM payment_settings s WHERE s.company_id = d.company_id AND s.enabled),
    'lines', (SELECT jsonb_agg(jsonb_build_object('description', l.description, 'quantity', l.quantity::text, 'unitPrice', l.unit_price::text, 'vatRate', l.vat_rate::text,
       'netAmount', l.net_amount::text, 'vatAmount', l.vat_amount::text,
       'discountPct', l.discount_pct::text, 'discountAmount', l.discount_amount::text, 'docDiscount', l.doc_discount::text) ORDER BY l.line_no) FROM document_lines l WHERE l.document_id = d.id))
  FROM document_links k JOIN documents d ON d.id = k.document_id JOIN companies co ON co.id = d.company_id JOIN contacts c ON c.id = d.contact_id
  WHERE k.token_hash = p_token_hash AND k.revoked_at IS NULL AND k.expires_at > now()
$$;
