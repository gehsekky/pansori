// SRD 5.2.1 Mirror of Life Trapping — foes within 30 feet that see their
// reflection make a DC 15 Charisma save or are trapped in one of twelve cells.

import { CORRIDOR_ID, makeChar, makeState } from '../../test-fixtures.js';
import type { Character, Enemy, GameState, Seed } from '../../types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateChoices, takeAction } from '../../services/gameEngine.js';
import { MIRROR_CELLS } from '../../services/actions/castSpell/itemEffects.js';
import { SRD_ITEMS } from '../../campaignData/srd/items.js';
import { SRD_SPELLS } from '../../campaignData/srd/spells.js';
import { context as baseCtx } from '../fixtures/testContext.js';

afterEach(() => vi.restoreAllMocks());

const lootTable = [...baseCtx.lootTable, ...Object.values(SRD_ITEMS)];
const spellTable = { ...baseCtx.spellTable, ...SRD_SPELLS };
const ctx = { ...baseCtx, lootTable, spellTable };
const NEAR = `${CORRIDOR_ID}#0`;
const FAR = `${CORRIDOR_ID}#1`;

const foe = (id: string, over: Partial<Enemy> = {}): Enemy =>
  ({
    id,
    name: id === NEAR ? 'Ogre' : 'Gnoll',
    hp: 60,
    maxHp: 60,
    ac: 10,
    damage: '1d4',
    toHit: 3,
    xp: 450,
    cha: 7,
    ...over,
  }) as Enemy;
const seedWith = (near: Partial<Enemy> = {}): Seed => ({
  context_id: ctx.id,
  world_name: 'M',
  ship_name: 'M',
  intro: '',
  seed_id: 'm',
  rooms: [{ id: CORRIDOR_ID, name: 'Hall', desc: '' }],
  enemies: { [CORRIDOR_ID]: [foe(NEAR, near), foe(FAR)] },
  loot: {},
  npcs: {},
});

function bearer(cells?: unknown[]): Character {
  return makeChar({
    id: 'pc-1',
    name: 'Bram',
    character_class: 'Fighter',
    level: 5,
    hp: 40,
    max_hp: 40,
    xp: 0,
    inventory: [
      {
        ...SRD_ITEMS.mirror_of_life_trapping,
        instance_id: 'i0',
        ...(cells ? { mirror_cells: cells } : {}),
      },
    ],
  });
}

const ent = (id: string, isEnemy: boolean, x: number, conditions: string[] = []) => ({
  id,
  isEnemy,
  pos: { x, y: 2 },
  hp: isEnemy ? 60 : 40,
  maxHp: isEnemy ? 60 : 40,
  conditions,
  condition_durations: {},
});
/** The near foe stands 10 feet away; the far one 50 feet. */
function fight(c: Character, nearConditions: string[] = []): GameState {
  return {
    ...makeState({ id: c.id }, { current_room: CORRIDOR_ID, combat_active: true }),
    characters: [c],
    active_character_id: c.id,
    initiative_order: [
      { id: c.id, roll: 18, is_enemy: false },
      { id: NEAR, roll: 5, is_enemy: true },
      { id: FAR, roll: 4, is_enemy: true },
    ],
    initiative_idx: 0,
    entities: [ent(c.id, false, 1), ent(NEAR, true, 3, nearConditions), ent(FAR, true, 11)],
  };
}

const use = (st: GameState, spellId: string, seed = seedWith()) =>
  takeAction({
    action: { type: 'cast_spell', spellId, slotLevel: 1, itemInstanceId: 'i0' } as never,
    history: [],
    state: st,
    seed,
    context: ctx,
  });
const pc = (st: GameState) => st.characters.find((c) => c.id === 'pc-1')!;
const cells = (st: GameState) => pc(st).inventory[0].mirror_cells as { name: string }[];
const dice = (frac: number) => vi.spyOn(Math, 'random').mockReturnValue(frac);
const offered = (st: GameState, label: string) =>
  generateChoices(st, seedWith(), ctx).some((c) => c.label.includes(label));

describe('Mirror of Life Trapping', () => {
  it('weighs 50 pounds and is only raised in a fight', () => {
    expect(SRD_ITEMS.mirror_of_life_trapping.weight).toBe(50);
    const calm = {
      ...makeState({ id: 'pc-1' }, { current_room: CORRIDOR_ID, combat_active: false }),
      characters: [bearer()],
      active_character_id: 'pc-1',
    };
    expect(offered(calm, 'Activate the Mirror')).toBe(false);
    expect(offered(fight(bearer()), 'Activate the Mirror')).toBe(true);
  });

  it('a failed DC 15 Charisma save traps a foe within 30 feet; farther foes are untouched', async () => {
    dice(0);
    const r = await use(fight(bearer()), 'mirror_activate');
    expect(r.narrative).toContain('Ogre: trapped!');
    expect(r.narrative).not.toContain('Gnoll');
    expect(r.newState.enemies_killed).toContain(NEAR);
    expect(r.newState.enemies_killed).not.toContain(FAR);
    expect(r.newState.combat_active).toBe(true);
    expect(cells(r.newState).map((p) => p.name)).toEqual(['Ogre']);
    expect(pc(r.newState).xp).toBe(450);
  });

  it('a made save, a Construct and a Blinded foe all escape', async () => {
    dice(0.99);
    const saved = await use(fight(bearer()), 'mirror_activate');
    expect(saved.narrative).toContain('Ogre: saves.');
    vi.restoreAllMocks();
    dice(0);
    const golem = await use(
      fight(bearer()),
      'mirror_activate',
      seedWith({ creatureType: 'construct' })
    );
    expect(golem.narrative).toContain('a Construct');
    const blind = await use(fight(bearer(), ['blinded']), 'mirror_activate');
    expect(blind.narrative).toContain('no foe within 30 feet');
    for (const r of [saved, golem, blind]) expect(cells(r.newState)).toEqual([]);
  });

  it('a full mirror lets a random older prisoner go to make room', async () => {
    dice(0);
    const full = Array.from({ length: MIRROR_CELLS }, (_, i) => ({ name: `Prisoner ${i}` }));
    const r = await use(fight(bearer(full)), 'mirror_activate');
    expect(cells(r.newState)).toHaveLength(MIRROR_CELLS);
    expect(cells(r.newState).at(-1)!.name).toBe('Ogre');
    expect(r.narrative).toContain('the Prisoner 0 go to make room');
  });

  it('the second command word frees the latest prisoner', async () => {
    expect(offered(fight(bearer()), 'Free a Prisoner')).toBe(false);
    const st = fight(bearer([{ name: 'Troll' }, { name: 'Ogre' }]));
    expect(offered(st, 'Free a Prisoner')).toBe(true);
    const r = await use(st, 'mirror_free');
    expect(r.narrative).toContain('The Ogre steps out');
    expect(cells(r.newState).map((p) => p.name)).toEqual(['Troll']);
  });
});
