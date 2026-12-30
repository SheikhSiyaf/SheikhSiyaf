// Fills Arabic names in automatically from the English name, without overwriting what a person typed.
import { suggestArabicName } from '../../src/books/arabicName.ts';
import { suggestArabicText } from '../../src/books/arabicText.ts';

/** New Arabic name after the English name changes: follow the suggestion unless the person edited it. */
export function followArabic(oldEnglish: string, newEnglish: string, currentArabic: string): string {
  const untouched = !currentArabic.trim() || currentArabic === suggestArabicName(oldEnglish);
  return untouched ? suggestArabicName(newEnglish) : currentArabic;
}

/** The same for a line of text (an invoice line description): follow the suggestion until the person types their own Arabic. */
export function followArabicText(oldEnglish: string, newEnglish: string, currentArabic: string): string {
  const untouched = !currentArabic.trim() || currentArabic === suggestArabicText(oldEnglish);
  return untouched ? suggestArabicText(newEnglish) : currentArabic;
}

// The fields still fill themselves in. They no longer print a grey "filled in from the English name" line under the field.
export function ArabicTextHint(_p: { english: string; arabic: string }) {
  return null;
}

export function ArabicHint(_p: { english: string; arabic: string }) {
  return null;
}
