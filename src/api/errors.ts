// Turns database errors into plain-language messages. `key` lets the UI show the message in Arabic.
import { SecretUnreadable } from '../auth/secretBox.js';

export class HttpError extends Error {
  constructor(public status: number, message: string, public key?: string, public details?: string[]) {
    super(message);
  }
}

/**
 * A list sent in a request body, as a list. Anything else — a string, a number, an object — is a bad request, not a
 * crash. Without this, `(body.lines ?? []).map(...)` on a string throws "lines.map is not a function", which leaves
 * the server with an unhandled TypeError and answers 500. A screen never sends the wrong shape; anything else that
 * can reach the address can, and a 500 is both the wrong answer and a line in the error log for every attempt.
 * Found by test/routeProbe.test.ts on three routes (bank statement import, reminder settings, notifications read).
 */
export function listOf<T>(v: unknown, what = 'list'): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, `The ${what} is not in the right format.`, 'err.format');
  return v as T[];
}

const RAISED: [RegExp, string][] = [
  [/Enter the bank details before switching payments on/, 'err.payNeedBank'],
  [/not a valid Saudi IBAN/, 'err.payIban'],
  [/These are the details customers see now/, 'err.payBankSame'],
  [/no waiting change to cancel/, 'err.payNoChange'],
  [/Check the settings: review time/, 'err.paySettings'],
  [/Only the Owner role changes the bank details/, 'err.payOwnerOnly'],
  [/Enter the account name and the bank/, 'err.payBankText'],
  [/SWIFT code looks wrong/, 'err.paySwift'],
  [/at least one active person with the Owner role/, 'err.staffLastOwner'],
  [/cannot change your own/, 'err.staffSelf'],
  [/Built-in roles/, 'err.staffBuiltIn'],
  [/Move the people in this role/, 'err.staffRoleInUse'],
  [/A role with this name exists already/, 'err.staffRoleName'],
  [/must also be able to see/, 'err.staffNeedsView'],
  [/Only the platform owner can do this/, 'err.ownerOnly'],
  [/Only the gate \(Security\)/, 'err.gateNoAccess'],
  [/The truck is not ready/, 'err.gateNotReady'],
  [/already issued for this truck/, 'err.gateHasNote'],
  [/Give a reason for cancelling/, 'err.gateReason'],
  [/not inside the gate/, 'err.gateNotInside'],
  [/A truck that has/, 'err.gateClosed'],
  [/A stock adjustment does not carry a truck/, 'err.gateAdjustment'],
  [/period is locked/, 'err.periodLocked'],
  [/You can save at most \d+ testimonials/, 'err.tmFull'],
  [/You have \d+ testimonials saved/, 'err.tmLimitLow'],
  [/This month is signed off. Withdraw the sign-off/, 'err.signedOffLocked'],
  [/does not balance/, 'err.notBalanced'],
  [/at least two lines/, 'err.twoLines'],
  [/cost centre is required/, 'err.costCentreRequired'],
  [/already been reversed/, 'err.alreadyReversed'],
  [/itself a reversal/, 'err.isReversal'],
  [/cannot be changed or deleted/, 'err.immutable'],
  [/different company/, 'err.otherCompany'],
  [/first client user/, 'err.firstClientUser'],
  [/Only the Administrator/, 'err.adminOnly'],
  [/Issued documents are never changed/, 'err.docImmutable'],
  [/A credit note cannot be more/, 'err.creditTooMuch'],
  [/more than is due on/, 'err.overDue'],
  [/amounts settled are more than the payment/, 'err.overAllocated'],
  [/Payments are never changed/, 'err.paymentImmutable'],
  [/Sales lines use an income account/, 'err.salesAccount'],
  [/Purchase lines use an expense or asset account/, 'err.purchaseAccount'],
  [/Choose a customer for this document|Choose a supplier for this document|Choose a customer or supplier/, 'err.contact'],
  [/bank or cash account/, 'err.bankAccount'],
  [/Enter who was paid/, 'err.payee'],
  [/someone else must approve or reject/, 'err.selfApprove'],
  [/Give a reason for rejecting/, 'err.rejectReason'],
  [/A submitted claim cannot be changed/, 'err.claimLocked'],
  [/Choose an employee for this claim/, 'err.pickEmployee'],
  [/Choose a customer of this company for the project/, 'err.projectCustomer'],
  [/voided with a reversing entry/, 'err.expenseImmutable'],
  [/cannot move from/, 'err.quoteStatus'],
  [/A sent quotation cannot be changed/, 'err.quoteImmutable'],
  [/same role for every client/, 'err.sameRole'],
  [/only belong to their own company/, 'err.clientOneCompany'],
  [/Not enough stock/, 'err.notEnoughStock'],
  [/changes only through an approved correction|changes only through another correction/, 'err.attOverturn'],
  [/comes from the time clock/, 'err.attFromClock'],
  [/financial year is closed/, 'err.yearClosedPost'],
  [/Only an open invoice can be/, 'err.billOpenOnly'],
  [/Nothing is left to pay on this invoice/, 'err.payNothingDue'],
  [/Say in a few words what it is about/, 'err.supportSubject'],
  [/Write your message/, 'err.supportBody'],
  [/This booking has been billed|before the nights already billed|This extra has been billed|A bill is (never changed|freed only)/, 'err.roomBilled'],
  [/Bill every night before checking out|Bill every extra before checking out/, 'err.roomBillFirst'],
  [/This booking is finished/, 'err.roomFinished'],
  [/The booking holds only/, 'err.depositTooMuch'],
  [/A deposit pays only/, 'err.depositInvoice'],
  [/A deposit is taken before or during the stay/, 'err.depositWhen'],
  [/A deposit movement is never changed/, 'err.depositFixed'],
  [/A booking goes from reserved/, 'err.roomStatus'],
  [/of this advance receipt is left to apply|advances applied would be more|advances applied \(/, 'err.advanceTooMuch'],
  [/An advance is applied only to an invoice to the same customer/, 'err.advanceOtherCustomer'],
  [/advance receipt has been applied to an invoice/, 'err.advanceReceiptApplied'],
  [/applied to a draft final invoice|applied only to a draft/, 'err.advanceDraft'],
  [/This room takes at most \d+ guests/, 'err.roomCapacity'],
  [/This room is not in service/, 'err.roomOutOfService'],
  [/This room has bookings to come/, 'err.roomHasBookings'],
  [/Choose a guest who is a customer/, 'err.roomGuest'],
  [/already rented out on some of these dates|Only \d+ of this item exist/, 'err.rentalBooked'],
  [/has been billed|billed period is|billed and no longer change|before the end of what has been billed/, 'err.rentalBilled'],
  [/Record the return of every item|Bill the rental up to the return dates/, 'err.rentalReturnFirst'],
  [/Hours are recorded only|Record hours on days the item was out/, 'err.rentalHourBasis'],
  [/Give the item at least one rate/, 'err.rentalNoRate'],
  [/Connect an active bank account/, 'err.feedAccount'],
  [/a disconnected feed stays disconnected/, 'err.feedDisconnected'],
  [/This invoice cannot be paid online/, 'err.payNotOnline'],
  [/before turning online payments on/, 'err.paySetup'],
  [/bank or cash accounts for online payments/, 'err.payAccount'],
  [/An issued invoice is not changed/, 'err.billFixed'],
  [/must be of the same type as its parent/, 'err.accountParentType'],
  [/cannot be its own parent/, 'err.accountParentSelf'],
  [/inside itself \(a loop\)/, 'err.accountParentLoop'],
  [/parent account must be in the same company/, 'err.accountParentCompany'],
  [/at most three levels/, 'err.accountParentDepth'],
  [/type cannot change while the account has sub-accounts/, 'err.accountParentTypeChange'],
  [/Say why the invoice is voided/, 'err.voidReason'],
  [/in a closed year. Reopen/, 'err.yearClosedMonth'],
  [/Only the Firm partner closes or reopens/, 'err.yearPartner'],
  [/A later year is closed/, 'err.yearLater'],
  [/is kept in [A-Z]{3}: give the/, 'err.fxNeedsAmount'],
  [/Only asset and liability accounts are kept in another currency/, 'err.fxNotMonetary'],
  [/stays in the company's currency. Add a new account/, 'err.fxSystemAccount'],
  [/has postings, so its currency no longer changes/, 'err.fxHasPostings'],
  [/times the rate/, 'err.fxTimesRate'],
  [/bank account in another currency is not supported/, 'err.fxBank'],
  [/A later month is already revalued/, 'err.fxLater'],
  [/overturned only through a correction request/, 'err.leaveOverturn'],
  [/recorded absent by the time clock/, 'err.leaveOverAbsence'],
  [/Someone else approves a correction/, 'err.corrSelf'],
  [/correction for some of these days is already waiting/, 'err.corrWaiting'],
  [/Choose days the time clock recorded as absent/, 'err.corrNotAbsent'],
  [/inside this person's approved leave/, 'err.corrLeaveDays'],
  [/This correction has been decided/, 'err.corrDecided'],
  [/Only the person who asked can withdraw/, 'err.corrWithdraw'],
  [/Say why it is rejected/, 'err.rejectReason'],
  [/Payroll for this month is posted|Payroll is posted for these dates/, 'err.attPosted'],
  [/Client roles are for client users/, 'err.roleClientOnly'],
  [/so its attendance no longer changes/, 'err.attPosted'],
  [/Only the platform owner/, 'err.ownerOnly'],
  [/already your sign-in email/, 'err.emailSame'],
  [/That address cannot be used/, 'err.emailChangeTaken'],
  [/Too many requests today/, 'err.emailTooMany'],
  [/Wait a few seconds before sending another test/, 'err.testWait'],
  [/You have sent 5 test emails today/, 'err.testLimit'],
  [/Only the platform owner has a backup email/, 'err.backupOwnerOnly'],
  [/A company runs its own books/, 'err.companyNoStaff'],
  [/Choose an accounting firm or a company/, 'err.tenantKind'],
  [/Enter the customer's name/, 'err.tenantName'],
  [/Only the accounting firm closes or reopens/, 'err.queryFirmOnly'],
  [/This query is closed/, 'err.queryClosed'],
  [/signed off; its checklist no longer changes/, 'err.checklistSigned'],
  [/Only a partner or reviewer signs off/, 'err.signoffRole'],
  [/signed off after it has ended/, 'err.signoffEarly'],
  [/Close this month's queries/, 'err.queriesOpen'],
  [/A sign-off is never/, 'err.signoffFixed'],
  [/Payroll is posted for these dates/, 'err.leavePosted'],
  [/already has leave on some of these days/, 'err.leaveOverlap'],
  [/so the join date can no longer change/, 'err.joinDateFixed'],
  [/final settlement is done/, 'err.settledFixed'],
  [/Posted payroll never changes|Posted payroll is never deleted/, 'err.payrollPosted'],
  [/This leave request is closed/, 'err.leaveClosed'],
  [/HR details are for employees|Choose an employee of this company/, 'err.employee'],
  [/Account codes have 4 digits/, 'err.accountCode'],
  [/has postings, so its code and type/, 'err.accountUsed'],
  [/Attachments of an issued document are kept/, 'err.attachmentKept'],
  [/Restaurant module is not turned on/, 'err.restaurantOff'],
  [/Menu items are sold to an income account/, 'err.recipeAccount'],
  [/Posted goods notes are never changed/, 'err.notePosted'],
  [/Stock changes only through/, 'err.stockDirect'],
  [/Add this employee's HR details first/, 'err.linkNoProfile'],
  [/A link is never deleted|link keeps its employee/, 'err.linkFixed'],
  [/claim sent by an employee is never|not changed. Decline it|already been dealt with/, 'err.claimDone'],
  [/Add at least one expense/, 'err.claimLines'],
  [/up to 30 expenses/, 'err.claimMany'],
  [/sent many claims/, 'err.claimDaily'],
  [/Expense \d+: enter a valid date/, 'err.claimDate'],
  [/cannot be in the future/, 'err.claimFuture'],
  [/more than a year old/, 'err.claimOld'],
  [/Expense \d+: enter the amount|must be above 0/, 'err.claimAmount'],
  [/say what it was for/, 'err.claimReason'],
  [/Expense \d+: choose the category|expense category of this company/, 'err.claimCategory'],
  [/Ask for up to 60 days/, 'err.leave60'],
  [/more than a month ago/, 'err.leavePast'],
  [/too far ahead/, 'err.leaveFar'],
  [/already has leave on some/, 'err.leaveOverlap'],
  [/sent many requests/, 'err.leaveDaily'],
  [/starts before you joined/, 'err.leaveBeforeJoin'],
  [/last day is before the first/, 'err.leaveDates'],
  [/A posted document is never changed/, 'err.docPosted'],
  [/up to 5 extra fields/, 'err.fieldMany'],
  [/still holds stock/, 'err.whHasStock'],
  [/Make another warehouse the default/, 'err.whDefaultArchive'],
  [/posted stock count is never changed/, 'err.countPosted'],
  [/posted transfer is never changed/, 'err.transferPosted'],
  [/Stock adjustments are posted to an expense account/, 'err.adjustmentAccount'],
  [/This warehouse is archived|receiving warehouse is archived/, 'err.whArchived'],
  [/Imported statement lines are never changed/, 'err.statementImmutable'],
  [/matched statement line cannot be removed/, 'err.lineMatched'],
  [/not the amount on the statement/, 'err.matchAmount'],
  [/same bank account/, 'err.matchAccount'],
  [/Run depreciation up to/, 'err.depBeforeDisposal'],
  [/already booked for months after this date/, 'err.disposeAfterRuns'],
  [/runs one month at a time/, 'err.depNextMonth'],
  [/future month/, 'err.depFuture'],
  [/disposed asset never changes/, 'err.assetDisposed'],
  [/Depreciation has been booked on this asset/, 'err.assetLocked'],
  [/Goods received are credited/, 'err.noteAccount'],
  [/Choose a supplier \(goods received\)/, 'err.noteContact'],
  [/Only the person who sent these documents/, 'err.portalNotYours'],
  [/e-invoicing device is not active/, 'err.einvNoDevice'],
  [/needs approval before it is issued/, 'err.needsApproval'],
  [/payment needs approval before it is made/, 'err.paymentNeedsApproval'],
  [/This is waiting for approval/, 'err.waitingApproval'],
  [/someone else must approve or reject it/, 'err.selfApprove'],
  [/Your role does not allow approving/, 'err.roleNoApprove'],
  [/not one of the people chosen to decide/, 'err.notChosenApprover'],
  [/An approver must be an active person of this company whose title may approve/, 'err.approverNotAllowed'],
  [/This payment is not approved/, 'err.approvalNotApproved'],
  [/not the one that was approved/, 'err.approvalMismatch'],
  [/Only drafts are sent for approval/, 'err.approvalDraft'],
  [/An approval request (is never deleted|is not changed|cannot move)/, 'err.approvalFixed'],
  [/The e-invoice chain moved on/, 'err.einvChain'],
  [/An e-invoice is never changed|The authority has answered for this e-invoice/, 'err.einvFixed'],
  [/Only issued invoices and credit notes are e-invoiced/, 'err.einvDocType'],
  [/A device keeps its key|invoice counter moves only|A retired device stays retired/, 'err.einvDevice'],
  [/Your accountant has dealt with these documents/, 'err.portalDealt'],
  [/This request is already dealt with/, 'err.portalRequestDone'],
  [/published after the month has ended/, 'err.letterEarly'],
  [/A published report is not changed/, 'err.letterFixed'],
  [/Sent documents are not changed/, 'err.portalFixed'],
];

const CONSTRAINTS: Record<string, [string, string]> = {
  sa_cr_format: ['A Saudi CR number has 10 digits.', 'err.saCr'],
  sa_vat_format: ['A Saudi VAT number has 15 digits, starting and ending with 3.', 'err.saVat'],
  vat_number_when_registered: ['Enter the VAT number, or choose VAT unregistered.', 'err.vatNumber'],
  currency_matches_country: ['The currency does not match the country.', 'err.currency'],
  cr_number_unique: ['A client with this registration number already exists.', 'err.crTaken'],
  vat_number_unique: ['A client with this VAT number already exists.', 'err.vatTaken'],
  users_email_unique: ['A user with this email already exists.', 'err.emailTaken'],
  users_email_check: ['Enter a valid email address.', 'err.email'],
  employee_is_only_employee: ['An employee cannot also be a customer or supplier.', 'err.employeeOnly'],
  contacts_employee_no: ['Another employee already has this employee number.', 'err.employeeNoTaken'],
  contact_sa_vat: ['A Saudi VAT number has 15 digits, starting and ending with 3.', 'err.saVat'],
  line_net_is_qty_times_price: ['A line amount does not equal quantity x price.', 'err.lineNumbers'],
  line_vat_is_net_times_rate: ['A line VAT amount is not right.', 'err.lineNumbers'],
  // 0059 replaced line_vat_is_net_times_rate with these two: a line's VAT is now its share of the category's VAT,
  // rounded once on the document, so a line may sit up to one halala from its own amount times the rate.
  line_vat_near_its_own_share: ['A line VAT amount is not right.', 'err.lineNumbers'],
  line_fx_vat_near_its_own_share: ['A line VAT amount is not right.', 'err.lineNumbers'],
  bank_accounts_iban: ['Another bank account already has this IBAN.', 'err.ibanTaken'],
  bank_accounts_number: ['Another bank account already has this account number.', 'err.bankNumberTaken'],
  bank_accounts_iban_check: ['This IBAN is not right.', 'err.iban'],
  recipes_company_id_name_key: ['Another menu item already has this name.', 'err.recipeNameTaken'],
  accounts_company_id_code_key: ['Another account already has this code.', 'err.accountCodeTaken'],
  client_roles_firm_name_key: ['Another role already has this title.', 'err.roleTaken'],
  items_company_id_sku_key: ['Another item already has this code.', 'err.skuTaken'],
  items_company_barcode_key: ['Another item already has this barcode.', 'err.barcodeTaken'],
  items_qty_on_hand_check: ['Not enough stock.', 'err.notEnoughStock'],
  contact_building_number: ['The building number has 4 digits.', 'err.buildingNumber'],
  contact_postal_code: ['The postal code has 5 digits.', 'err.postalCode'],
  einvoices_one_per_document: ['This invoice already has an e-invoice.', 'err.einvExists'],
  approval_requests_open_document: ['This is already waiting for approval.', 'err.waitingApproval'],
};

interface PgError { code?: string; message: string; constraint?: string }

export function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  // A stored secret that will not decrypt: the server is running with a different ENCRYPTION_KEY than the one the
  // database was written with. Say that, rather than leave an operator restoring a backup with a bare 500.
  if (err instanceof SecretUnreadable) return new HttpError(500, err.message, err.key);
  const e = err as PgError;
  const known = e.constraint ? CONSTRAINTS[e.constraint] : undefined;
  switch (e.code) {
    case 'P0001': {
      const key = RAISED.find(([re]) => re.test(e.message))?.[1];
      return new HttpError(400, e.message, key);
    }
    case '42501':
      return new HttpError(403, 'Your role does not allow this.', 'err.forbidden');
    case '55P03':
    case '40P01':   // two erases (or an erase and a request) waiting on each other: the database ends one of them
      return new HttpError(503, 'The system is busy for a moment. Try again in a minute.', 'err.busy');
    case '23505':
    case '23514':
      if (known) return new HttpError(400, known[0], known[1]);
      if (e.constraint?.startsWith('journal_lines_check'))
        return new HttpError(400, 'Each line needs a debit or a credit amount, not both, and never negative.', 'err.lineAmounts');
      return new HttpError(400, 'Some details are not valid.', 'err.invalid');
    case '23502':
      return new HttpError(400, 'Fill in all required fields.', 'err.required');
    case '23P01':
      // Overlaps the database refuses: a room booked twice, two seasons on the same dates, or accounting periods.
      if (e.constraint === 'bookings_room_id_daterange_excl') return new HttpError(400, 'This room is already booked on some of these nights.', 'err.roomBooked');
      if (e.constraint === 'room_rates_room_type_id_daterange_excl') return new HttpError(400, 'This season overlaps another season of the same room type.', 'err.roomSeasonOverlap');
      if (e.constraint === 'booking_bills_booking_id_daterange_excl') return new HttpError(400, 'These nights have already been billed.', 'err.roomBilled');
      return new HttpError(400, 'This period overlaps another period.', 'err.overlap');
    case '23503':
      return new HttpError(400, 'Something you picked no longer exists.', 'err.missing');
    case '22P02':
    case '22007':
    case '22008':
    case '22003':
      return new HttpError(400, 'Some values are not in the right format.', 'err.format');
    default:
      return new HttpError(500, 'Something went wrong. Please try again.', 'err.server');
  }
}
