// SRD 5.2.1 Ioun Stone of Mastery — the bearer's Proficiency Bonus rises by 1,
// so everything built on it (attack rolls, save DCs, proficient saves and
// checks) rises with it.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  profBonus,
  resolvePlayerAttack,
  rollConditionSave,
  spellSaveDC,
} from '../../services/rulesEngine.js';
import type { Character } from '../../types.js';
import { SRD_ITEMS } from '../../campaignData/srd/items.js';
import { context as baseCtx } from '../fixtures/testContext.js';
import { makeChar } from '../../test-fixtures.js';
import { syncSetAbilities } from '../../services/wornEffects.js';

afterEach(() => vi.restoreAllMocks());

const lootTable = [...baseCtx.lootTable, ...Object.values(SRD_ITEMS)];

function bearer(attuned = true): Character {
  const c = makeChar({
    id: 'pc-1',
    name: 'Ilse',
    character_class: 'Fighter',
    level: 5,
    str: 14,
    inventory: [{ ...SRD_ITEMS.ioun_stone_of_mastery, instance_id: 'i0' }],
    attuned_items: attuned ? ['i0'] : [],
  });
  syncSetAbilities(c, lootTable);
  return c;
}

describe('Ioun Stone of Mastery', () => {
  it('needs attunement', () => {
    expect(SRD_ITEMS.ioun_stone_of_mastery.requiresAttunement).toBe(true);
  });

  it('raises the Proficiency Bonus by 1 only while attuned', () => {
    expect(profBonus(5)).toBe(3);
    expect(profBonus(bearer())).toBe(4);
    expect(profBonus(bearer(false))).toBe(3);
  });

  it('lifts save DCs, attack rolls and proficient saves', () => {
    const c = bearer();
    expect(spellSaveDC(c, 16)).toBe(15); // 8 + 4 + 3
    expect(spellSaveDC(bearer(false), 16)).toBe(14);

    const atk = resolvePlayerAttack(c, '1d8', 10);
    expect(atk.prof).toBe(4);

    // d20 = 10 (+2 Str, +4 PB) makes a DC 16 proficient Strength save; +3 wouldn't.
    vi.spyOn(Math, 'random').mockReturnValue(0.45);
    expect(rollConditionSave('str', 14, 16, true, c)).toBe(false);
    expect(rollConditionSave('str', 14, 16, true, bearer(false))).toBe(true);
  });
});
