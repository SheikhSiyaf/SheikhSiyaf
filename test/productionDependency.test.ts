// Production works on stock, so it can never be bought or chosen without Inventory.
import { describe, it, expect } from 'vitest';
import { cleanModules } from '../src/books/modules.js';

describe('Production brings Inventory with it', () => {
  it('choosing Production adds Inventory; Inventory alone does not add Production; nothing else is added', () => {
    expect(cleanModules(['Production'])).toEqual(['Inventory', 'Production']);
    expect(cleanModules(['Inventory'])).toEqual(['Inventory']);
    expect(cleanModules(['Production', 'Inventory', 'HRM'])).toEqual(['Inventory', 'HRM', 'Production']);
    expect(cleanModules(['Production', 'Nonsense'])).toEqual(['Inventory', 'Production']);
    expect(cleanModules(undefined)).toEqual([]);
  });
});
