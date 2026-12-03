// SRD 5.2.1 Dragon Orb — peer into it (DC 15 Charisma save) to master it, or be
// Charmed by it while attuned; its master casts its spells from 7 charges and
// can call the chromatic dragons once an hour.

import { CORRIDOR_ID, makeChar, makeState } from '../../test-fixtures.js';
import type { Character, GameState, Seed } from '../../types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateChoices, takeAction } from '../../services/gameEngine.js';
import { orbBond, planItemCast } from '../../services/chargedItems.js';
import { SRD_ITEMS } from '../../campaignData/srd/items.js';
import { SRD_SPELLS } from '../../campaignData/srd/spells.js';
import { context as baseCtx } from '../fixtures/testContext.js';

afterEach(() => vi.restoreAllMocks());

const lootTable = [...baseCtx.lootTable, ...Object.values(SRD_ITEMS)];
const spellTable = { ...baseCtx.spellTable, ...SRD_SPELLS };
const ctx = { ...baseCtx, lootTable, spellTable };
const seed: Seed = {
  context_id: ctx.id,
  world_name: 'D',
  ship_name: 'D',
  intro: '',
  seed_id: 'd',
  rooms: [{ id: CORRIDOR_ID, name: 'Hoard', desc: '' }],
  enemies: {},
  loot: {},
  npcs: {},
};

function bearer(bond?: 'controlled' | 'charmed', id = 'pc-1'): Character {
  return makeChar({
    id,
    name: 'Ilse',
    character_class: 'Fighter',
    level: 5,
    cha: 10,
    hp: 20, // hurt, so healing and a Short Rest are on offer
    max_hp: 40,
    hit_dice_remaining: 5,
    inventory: [
      {
        ...SRD_ITEMS.dragon_orb,
        instance_id: 'orb',
        ...(bond ? { orb_bond: { charId: 'pc-1', state: bond } } : {}),
      },
    ],
    attuned_items: ['orb'],
  });
}

const calm = (c: Character): GameState => ({
  ...makeState({ id: c.id }, { current_room: CORRIDOR_ID, combat_active: false }),
  characters: [c],
  active_character_id: c.id,
});
const labels = (st: GameState) =>
  generateChoices(st, seed, ctx)
    .map((c) => c.label)
    .filter((l) => l.startsWith('Dragon Orb'));
const act = (st: GameState, action: object) =>
  takeAction({ action: action as never, history: [], state: st, seed, context: ctx });
const use = (st: GameState, spellId: string, slotLevel = 1) =>
  act(st, { type: 'cast_spell', spellId, slotLevel, itemInstanceId: 'orb' });
const pc = (st: GameState) => st.characters[0];
const orb = (st: GameState) => pc(st).inventory.find((i) => i.instance_id === 'orb')!;

describe('Dragon Orb', () => {
  it('is an Artifact that needs attunement, with 7 charges regaining 1d4+3', () => {
    const o = SRD_ITEMS.dragon_orb;
    expect(o.requiresAttunement).toBe(true);
    expect(o.charges).toEqual({ max: 7, regain: '1d4+3' });
    expect(o.desc).toContain('(Artifact; requires attunement.)');
  });

  it('before anyone masters it, only peering into it is offered', () => {
    expect(labels(calm(bearer()))).toEqual(['Dragon Orb — Peer into the Orb']);
    const plan = planItemCast(bearer(), 'orb', SRD_SPELLS.daylight, 3, lootTable);
    expect(plan).toEqual({ error: 'You must peer into the Dragon Orb and master it first.' });
  });

  it('a made DC 15 Charisma save masters it and opens its spells', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const r = await use(calm(bearer()), 'dragon_orb_peer');
    expect(r.narrative).toContain('the orb answers to Ilse');
    expect(orbBond(pc(r.newState), orb(r.newState))).toBe('controlled');
    const offered = labels(r.newState);
    expect(offered).toContain('Dragon Orb — cast Cure Wounds (level 9) (4 charges)');
    expect(offered).toContain('Dragon Orb — cast Daylight (1 charge)');
    expect(offered).toContain('Dragon Orb — cast Death Ward (2 charges)');
    expect(offered).toContain('Dragon Orb — cast Detect Magic');
    expect(offered).toContain('Dragon Orb — cast Scrying (3 charges)');
    expect(offered).toContain('Dragon Orb — Call Dragons');
    expect(offered).not.toContain('Dragon Orb — Peer into the Orb');
    const plan = planItemCast(pc(r.newState), 'orb', SRD_SPELLS.scrying, 5, lootTable);
    expect(plan).toMatchObject({ cost: 3, dc: 18 });
  });

  it('a failed save leaves the PC Charmed: no spells, and no ending the attunement', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const r = await use(calm(bearer()), 'dragon_orb_peer');
    expect(r.narrative).toContain('Charmed by the orb');
    expect(orbBond(pc(r.newState), orb(r.newState))).toBe('charmed');
    expect(labels(r.newState)).toEqual([]);
    const plan = planItemCast(pc(r.newState), 'orb', SRD_SPELLS.daylight, 3, lootTable);
    expect(plan).toMatchObject({ error: expect.stringContaining('thrall') });
    const out = await act(r.newState, { type: 'de_attune', instanceId: 'orb' });
    expect(out.narrative).toContain("won't let you go");
    expect(pc(out.newState).attuned_items).toContain('orb');
  });

  it('control ends with the attunement, and is never passed on with the orb', async () => {
    const r = await act(calm(bearer('controlled')), { type: 'de_attune', instanceId: 'orb' });
    expect(pc(r.newState).attuned_items).not.toContain('orb');
    expect(orb(r.newState).orb_bond).toBeUndefined();
    // Someone else holding a mastered orb must peer into it themselves.
    const other = bearer('controlled', 'pc-2');
    expect(orbBond(other, other.inventory[0])).toBeUndefined();
    expect(labels(calm(other))).toEqual(['Dragon Orb — Peer into the Orb']);
  });

  it('spells spend its charges; Call Dragons waits an hour (a rest)', async () => {
    const lit = await use(calm(bearer('controlled')), 'daylight', 3);
    expect(orb(lit.newState).charges_used).toBe(1);

    const called = await use(calm(bearer('controlled')), 'dragon_orb_call');
    expect(called.narrative).toContain('40 miles in every direction');
    expect(labels(called.newState)).not.toContain('Dragon Orb — Call Dragons');
    const again = await use(called.newState, 'dragon_orb_call');
    expect(again.narrative).toContain('still quiet');
    const rested = await act(called.newState, { type: 'short_rest' });
    expect(labels(rested.newState)).toContain('Dragon Orb — Call Dragons');
  });
});
