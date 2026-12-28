# PDF Arabic strings: for a native speaker to review before launch

Every Arabic word or phrase the PDF documents print is listed here, with the English it stands for, so it can be checked in one sitting. Each phase adds its own section. Status: **not yet reviewed by a native speaker**.

## Engine (Phase B)
| English | Arabic | Where |
|---|---|---|
| Page 2 of 3 | صفحة 2 من 3 | footer of every page |

## Amount in words (Phase B)
Grammar rules followed (please confirm): the riyal count is written in the masculine; the halala count in the feminine (opposite gender of the number); 1 and 2 use the dual/singular forms (ريال سعودي واحد، ريالان سعوديان، هللة واحدة، هللتان); 3 to 10 take the plural (ريالات سعودية، هللات); 11 to 99 take the accusative singular with tanween (ريالاً سعودياً); round hundreds and thousands stay singular (مائة ريال سعودي، مائتا ألف ريال سعودي); the line ends with فقط.

| Amount | Arabic |
|---|---|
| 0 | صفر ريال سعودي فقط |
| 1 | ريال سعودي واحد فقط |
| 2 | ريالان سعوديان فقط |
| 3 | ثلاثة ريالات سعودية فقط |
| 11 | أحد عشر ريالاً سعودياً فقط |
| 100 | مائة ريال سعودي فقط |
| 0.01 | هللة واحدة فقط |
| 0.02 | هللتان فقط |
| 0.03 | ثلاث هللات فقط |
| 0.50 | خمسون هللة فقط |
| 2,587.50 | ألفان وخمسمائة وسبعة وثمانون ريالاً سعودياً وخمسون هللة فقط |
| 7,302.50 | سبعة آلاف وثلاثمائة واثنان ريالاً سعودياً وخمسون هللة فقط |
| 1,000,000 | مليون ريال سعودي فقط |
| 3,500,000 | ثلاثة ملايين وخمسمائة ألف ريال سعودي فقط |

Open question for the reviewer: "واثنان ريالاً" (…302) is the form the code writes; some style guides write "واثنان" only for the masculine nominative and prefer "وإثنين" in this position. Tell us which house style to use.

Word lists (all of them live in `src/pdf/words.ts`): units, teens, tens, hundreds, and the scale words ألف / آلاف / ألفاً, مليون / ملايين / مليوناً, مليار / مليارات / ملياراً.

## Tax documents (Phase C)
The tax invoice, simplified tax invoice, credit note and debit note print every label in English and Arabic. Please check each Arabic line.

| English | Arabic | Where |
|---|---|---|
| Tax Invoice | فاتورة ضريبية | document title |
| Credit Note | إشعار دائن | document title |
| Document no. | رقم المستند | label (number) |
| Issue date | تاريخ الإصدار | label (issue) |
| Time | الوقت | label (time) |
| Supply date | تاريخ التوريد | label (supply) |
| Due date | تاريخ الاستحقاق | label (due) |
| Original invoice | الفاتورة الأصلية | label (original) |
| Reason | السبب | label (reason) |
| Payment terms | شروط الدفع | label (terms) |
| days | يوم | label (days) |
| Seller | البائع | label (seller) |
| Buyer | المشتري | label (buyer) |
| VAT no. | الرقم الضريبي | label (vat) |
| TRN | رقم التسجيل الضريبي | label (trn) |
| CR no. | السجل التجاري | label (cr) |
| Description | الوصف | label (desc) |
| Qty | الكمية | label (qty) |
| Unit price | سعر الوحدة | label (price) |
| Net | الصافي | label (net) |
| VAT % | نسبة الضريبة | label (rate) |
| VAT | الضريبة | label (vatAmt) |
| Total | الإجمالي | label (total) |
| Total (excluding VAT) | الإجمالي (غير شامل الضريبة) | label (totNet) |
| Total VAT | إجمالي الضريبة | label (totVat) |
| Total (including VAT) | الإجمالي (شامل الضريبة) | label (totGross) |
| Advance payments deducted | الدفعات المقدمة المخصومة | label (prepaid) |
| Amount in words | المبلغ كتابةً | label (words) |
| Bank details | البيانات البنكية | label (bank) |
| IBAN | رقم الآيبان | label (iban) |
| Notes | ملاحظات | label (notes) |
| Created with Nusuh Books | أُنشئ بواسطة نصوح بوكس | label (madeWith) |
| ZATCA QR code | رمز هيئة الزكاة والضريبة والجمارك | label (qrNote) |
| Not yet cleared by ZATCA | لم تعتمدها الهيئة بعد | label (notCleared) |
| Zero-rated | نسبة صفرية | label (zero) |
| Exempt | معفاة | label (exempt) |
| Outside the scope of VAT | خارج نطاق الضريبة | label (oos) |
| Amount due | المبلغ المستحق | totals, after advance payments |

## Quotation, purchase order, receipt and statement (Phase D)
Please check each Arabic line. The quotation and purchase order use the tax-document labels above plus these.

| English | Arabic | Where |
|---|---|---|
| Quotation | عرض سعر | document title |
| Purchase Order | أمر شراء | document title |
| Valid until | صالح حتى | label (validUntil) |
| Delivery date | تاريخ التسليم | label (delivery) |
| From | من | label (from) |
| Prepared for | مقدم إلى | label (preparedFor) |
| Buyer (ordering) | المشتري (الطالب) | label (poBuyer) |
| Supplier | المورد | label (supplier) |
| Payment Receipt | سند قبض | label (receipt) |
| Payment Voucher | سند صرف | label (voucher) |
| Refund Voucher | سند رد مبلغ | label (refundIn) |
| Refund Receipt | إيصال استرداد | label (refundOut) |
| Statement of Account | كشف حساب | label (statement) |
| Number | الرقم | label (number) |
| Date | التاريخ | label (date) |
| Payment method | طريقة الدفع | label (method) |
| Reference | المرجع | label (ref) |
| Account | الحساب | label (account) |
| Received from | استلمنا من | label (receivedFrom) |
| Paid to | دفعنا إلى | label (paidTo) |
| Amount | المبلغ | label (amount) |
| Amount in words | المبلغ كتابةً | label (words) |
| Applied to | مسدد على | label (applied) |
| Document no. | رقم المستند | label (docNo) |
| Date | التاريخ | label (docDate) |
| Document total | إجمالي المستند | label (docTotal) |
| Applied | المسدد | label (appliedAmt) |
| Not applied to a document | غير مسدد على مستند | label (unallocated) |
| VOIDED | ملغى | label (voided) |
| Received by | المستلم | label (signed) |
| Signature | التوقيع | label (signature) |
| Period | الفترة | label (period) |
| Customer | العميل | label (customer) |
| Opening balance | الرصيد الافتتاحي | label (opening) |
| Balance due | الرصيد المستحق | label (closing) |
| Total charged | إجمالي المدين | label (debits) |
| Total received | إجمالي الدائن | label (credits) |
| Description | البيان | label (desc) |
| Debit | مدين | label (debit) |
| Credit | دائن | label (credit) |
| Balance | الرصيد | label (balance) |
| Open invoices | الفواتير المفتوحة | label (openInv) |
| Due date | تاريخ الاستحقاق | label (due) |
| Amount due | المبلغ المستحق | label (amtDue) |
| Days overdue | أيام التأخير | label (overdue) |
| Age of what is due | أعمار الذمم | label (aging) |
| Not yet due | غير مستحق | label (current) |
| 1–30 days | 1–30 يوماً | label (d30) |
| 31–60 days | 31–60 يوماً | label (d60) |
| 61–90 days | 61–90 يوماً | label (d90) |
| Over 90 days | أكثر من 90 يوماً | label (d90p) |
| VAT no. | الرقم الضريبي | label (vat) |
| Notes | ملاحظات | label (notes) |
| Created with Nusuh Books | أُنشئ بواسطة نصوح بوكس | label (madeWith) |
| Nothing is due. | لا يوجد مبلغ مستحق. | label (none) |
| Bank transfer | تحويل بنكي | payment method |
| Cash | نقداً | payment method |
| Card | بطاقة | payment method |
| Cheque | شيك | payment method |
| Other | أخرى | payment method |

## Master prompt phase 1: date rules and logo (new Arabic text, for review)

| English | Arabic | Where |
|---|---|---|
| Set when you issue it | يُحدَّد عند الإصدار | Invoice form, date field |
| The system stamps today's date and time when you issue. It cannot be typed or changed. | يختم النظام تاريخ اليوم ووقته عند الإصدار، ولا يمكن كتابته أو تغييره. | hint under the date |
| Supply date / Supply period from / Supply period to | تاريخ التوريد / فترة التوريد من / فترة التوريد إلى | Invoice form |
| {days} days have passed since the end of the month of supply. A tax invoice should be issued within 15 days of the end of that month. You can still issue it now. | مرّ {days} يوماً على نهاية شهر التوريد. ينبغي إصدار الفاتورة الضريبية خلال 15 يوماً من نهاية ذلك الشهر. يمكنك إصدارها الآن. | reminder |
| A tax invoice cannot be dated in the future. ... | لا يجوز تأريخ الفاتورة الضريبية بتاريخ مستقبلي. ... | error |
| The supply period must end on or after the day it starts. | يجب أن تنتهي فترة التوريد في يوم بدايتها أو بعده. | error |
| On a light page / On a dark page | على صفحة فاتحة / على صفحة داكنة | Logo preview |
| PNG, JPG or SVG, up to 2 MB ... | ملف PNG أو JPG أو SVG حتى 2 ميغابايت ... | Logo hint and errors |


## Omani rial amount in words (src/pdf/words.ts, `amountInWordsOmr`): draft, for a native speaker to review
Rials: ريال عماني واحد · ريالان عمانيان · ثلاثة ريالات عمانية (3 to 10) · أحد عشر ريالاً عمانياً (11 to 99) · مائة ريال عماني (hundreds).
Baisa (feminine): بيسة واحدة · بيستان · ثلاث بيسات (3 to 10) · خمسمائة بيسة (11 and above). Joined with و, ending فقط. English: "Omani rial(s)", "baisa" (same word for one and many).
