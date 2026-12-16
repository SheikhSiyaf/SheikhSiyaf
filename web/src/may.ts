// Whether the signed-in person's title may do a named action (roles step R1, src/books/rights.ts). The server refuses the action either way; this only keeps a button out of sight.
import { rightAllowed } from '../../src/books/rights.ts';
import type { CompanyBooks } from './api.ts';

export const mayDo = (books: CompanyBooks, key: string | null | undefined): boolean => !key || rightAllowed(books.access?.limits, key);
