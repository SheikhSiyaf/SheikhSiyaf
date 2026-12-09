import { describe, expect, it } from 'vitest';
import { contractLeaveEarnedHundredths, earnedWithTerms, leaveTarget, leaveTermsProblem, legalMinDays, nextVacationDue, ticketTarget } from '../src/books/leaveTerms.js';

describe('contract leave terms (KSA art. 109: the law is the floor)', () => {
  it('the law floor is 21 days a year, in whole days for the cycle', () => {
    expect(legalMinDays(12)).toBe(21);
    expect(legalMinDays(18)).toBe(32);          // 31.5 rounds up: the contract may not give less than the law earns
    expect(legalMinDays(24)).toBe(42);
  });
  it('45 days every 18 months is allowed; 30 days every 18 months is below the law; half-given terms are refused', () => {
    expect(leaveTermsProblem(18, 45)).toBeNull();
    expect(leaveTermsProblem(18, 31)).toBe('law');
    expect(leaveTermsProblem(18, 32)).toBeNull();
    expect(leaveTermsProblem(18, null)).toBe('both');
    expect(leaveTermsProblem(null, null)).toBeNull();
    expect(leaveTermsProblem(3, 30)).toBe('range');
    expect(leaveTermsProblem(18.5, 45)).toBe('range');
    expect(leaveTermsProblem(120, 45)).toBe('range');
  });
  it('45 days every 18 months earns 30 days a year, exactly', () => {
    expect(contractLeaveEarnedHundredths('2025-01-01', '2025-12-31', 18, 45)).toBe(3000);
    expect(contractLeaveEarnedHundredths('2025-01-01', '2026-06-30', 18, 45)).toBe(4500);   // a full cycle: the whole 45 days
    expect(contractLeaveEarnedHundredths('2025-01-01', '2024-12-31', 18, 45)).toBe(0);
  });
  it('earned is never below the law: a contract that earns less than 30 after 5 years is lifted to the law', () => {
    // 32 days / 18 months = 21.33 a year; after 5 years the law gives 30 a year
    const sixYears = earnedWithTerms('2018-01-01', '2023-12-31', null, { leaveCycleMonths: 18, leaveCycleDays: 32 });
    const lawOnly = earnedWithTerms('2018-01-01', '2023-12-31', null, { leaveCycleMonths: null, leaveCycleDays: null });
    expect(sixYears).toBe(lawOnly);
    expect(earnedWithTerms('2025-01-01', '2025-12-31', null, { leaveCycleMonths: 18, leaveCycleDays: 45 })).toBe(3000);
  });
  it('the next vacation is a cycle after the join date, or after the return from the last one', () => {
    expect(nextVacationDue('2025-03-15', null, 18)).toBe('2026-09-15');
    expect(nextVacationDue('2025-03-15', '2026-09-30', 18)).toBe('2028-04-01');     // returns 1 Oct 2026, next 18 months later
    expect(nextVacationDue('2025-03-15', '2024-01-01', 12)).toBe('2026-03-15');     // an end date before the join date is ignored
  });
  it('the ticket provision grows through the cycle and stops at one ticket', () => {
    expect(ticketTarget(180000n, 18, '2025-01-01', '2025-06-30')).toBe(60000n);      // 6 of 18 months
    expect(ticketTarget(180000n, 18, '2025-01-01', '2026-06-30')).toBe(180000n);
    expect(ticketTarget(180000n, 18, '2025-01-01', '2030-01-01')).toBe(180000n);
    expect(ticketTarget(0n, 18, '2025-01-01', '2026-06-30')).toBe(0n);
    expect(ticketTarget(180000n, 18, '2025-01-01', '2024-12-31')).toBe(0n);
  });
  it('the leave provision is the days owed times a day of the full wage (1/30)', () => {
    expect(leaveTarget(3000, 1500000n)).toBe(1500000n);         // 30 days of a 15,000.00 wage = one month
    expect(leaveTarget(1050, 1500000n)).toBe(525000n);
    expect(leaveTarget(-200, 1500000n)).toBe(0n);
  });
});
