// SRD 5.2.1 Sphere of Annihilation + Talisman of the Sphere — a room hazard a
// PC can seize (DC 25 Arcana) and drive into foes (DC 19 Dex or 8d10 Force;
// reduced to 0 Hit Points, obliterated).

import { CORRIDOR_ID, makeChar, makeState } from '../../test-fixtures.js';
import type { Character, Enemy, GameState, Seed } from '../../types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateChoices, takeAction } from '../../services/gameEngine.js';
import { sphereBlockedCells, spherePos } from '../../services/annihilationSphere.js';
import { SRD_ITEMS } from '../../campaignData/srd/items.js';
import { context as baseCtx } from '../fixtures/testContext.js';

afterEach(() => vi.restoreAllMocks());

const ctx = { ...baseCtx, lootTable: [...baseCtx.lootTable, ...Object.values(SRD_ITEMS)] };
const FOE = `${CORRIDOR_ID}#0`;
const ROW = 2;

const ogre = (): Enemy =>
  ({
    id: FOE,
    name: 'Ogre',
    hp: 60,
    maxHp: 60,
    ac: 10,
    damage: '1d4',
    toHit: 3,
    xp: 450,
    dex: 8,
  }) as Enemy;
const seed = (): Seed => ({
  context_id: ctx.id,
  world_name: 'S',
  ship_name: 'S',
  intro: '',
  seed_id: 's',
  rooms: [
    {
      id: CORRIDOR_ID,
      name: 'Vault',
      desc: '',
      objects: [
        {
          id: 'orb',
          name: 'Black Sphere',
          desc: '',
          interactText: '',
          pos: { x: 3, y: ROW },
          sphereOfAnnihilation: true,
        },
      ],
    },
  ],
  enemies: { [CORRIDOR_ID]: [ogre()] },
  loot: {},
  npcs: {},
});

function wizard(id: string, name: string, talisman = false): Character {
  return makeChar({
    id,
    name,
    character_class: 'Wizard',
    level: 5,
    int: 20,
    dex: 10,
    hp: 30,
    max_hp: 30,
    xp: 0,
    inventory: talisman ? [{ ...SRD_ITEMS.talisman_of_the_sphere, instance_id: 't' }] : [],
    attuned_items: talisman ? ['t'] : [],
  });
}

const ent = (id: string, isEnemy: boolean, x: number, hp: number) => ({
  id,
  isEnemy,
  pos: { x, y: ROW },
  hp,
  maxHp: hp,
  conditions: [] as string[],
  condition_durations: {},
});
/** Ilse at x=1, Bram at x=0, the sphere at x=3, the Ogre at x=7. */
function fight(talisman = false, over: Partial<GameState> = {}): GameState {
  const chars = [wizard('pc-1', 'Ilse', talisman), wizard('pc-2', 'Bram')];
  return {
    ...makeState({ id: 'pc-1' }, { current_room: CORRIDOR_ID, combat_active: true }),
    characters: chars,
    active_character_id: 'pc-1',
    round: 3,
    initiative_order: [
      { id: 'pc-1', roll: 18, is_enemy: false },
      { id: 'pc-2', roll: 15, is_enemy: false },
      { id: FOE, roll: 5, is_enemy: true },
    ],
    initiative_idx: 0,
    entities: [ent('pc-1', false, 1, 30), ent('pc-2', false, 0, 30), ent(FOE, true, 7, 60)],
    ...over,
  };
}

const act = (st: GameState, action: object) =>
  takeAction({ action: action as never, history: [], state: st, seed: seed(), context: ctx });
const labels = (st: GameState) => generateChoices(st, seed(), ctx).map((c) => c.label);
const foeEnt = (st: GameState) => st.entities!.find((e) => e.id === FOE);
/** Feed Math.random a fixed queue (then 0.5). */
const rolls = (...q: number[]) =>
  vi.spyOn(Math, 'random').mockImplementation(() => (q.length ? q.shift()! : 0.5));
/** Every die rolls a 1. */
const ones = () => vi.spyOn(Math, 'random').mockReturnValue(0);
/** A state where Ilse already controls the sphere this round. */
const controlled = (talisman = false, round = 3) =>
  fight(talisman, {
    annihilation_spheres: {
      [CORRIDOR_ID]: { pos: { x: 3, y: ROW }, controllerId: 'pc-1', controlRound: round },
    },
  });

describe('Sphere of Annihilation — control', () => {
  it('is offered within 60 feet in a fight, and never as something to search', () => {
    expect(labels(fight()).some((l) => l.startsWith('Seize the Sphere'))).toBe(true);
    const calm = { ...fight(), combat_active: false };
    expect(labels(calm).some((l) => l.includes('Sphere'))).toBe(false);
  });

  it('a DC 25 Arcana success gives control until the next turn; it blocks movement', async () => {
    rolls(0.99); // d20 = 20, +5 Int = 25
    const r = await act(fight(), { type: 'sphere_control' });
    expect(r.narrative).toContain('it answers');
    expect(r.newState.annihilation_spheres?.[CORRIDOR_ID]).toMatchObject({
      controllerId: 'pc-1',
      controlRound: 3,
    });
    expect(sphereBlockedCells(r.newState, seed(), CORRIDOR_ID)).toEqual([{ x: 3, y: ROW }]);
  });

  it('a failed check pulls the sphere 10 feet toward the PC, who must dodge it', async () => {
    // The check (1) fails; the sphere reaches Ilse's square at x=1, she saves (20).
    rolls(0, 0.99);
    const r = await act(fight(), { type: 'sphere_control' });
    expect(r.narrative).toContain('drifts 10 feet toward');
    expect(r.narrative).toContain('throws themself aside');
    expect(spherePos(r.newState, seed(), CORRIDOR_ID)).toEqual({ x: 2, y: ROW });
  });

  it('the Talisman grants Advantage on the check', async () => {
    rolls(0, 0.99); // the two d20s: 1 and 20 — Advantage keeps the 20
    const r = await act(fight(true), { type: 'sphere_control' });
    expect(r.narrative).toContain('with Advantage from the Talisman');
    expect(r.newState.annihilation_spheres?.[CORRIDOR_ID]?.controllerId).toBe('pc-1');
  });

  it("a walk into the sphere's square is refused", async () => {
    const r = await act(fight(), { type: 'grid_move', entityId: 'pc-1', to: { x: 3, y: ROW } });
    expect(r.newState.entities!.find((e) => e.id === 'pc-1')!.pos).toEqual({ x: 1, y: ROW });
  });
});

describe('Sphere of Annihilation — driving it', () => {
  it('in control, a Bonus Action drives it 5 × Int mod feet at a foe', () => {
    const offers = generateChoices(controlled(), seed(), ctx).filter((c) =>
      c.label.startsWith('Drive the Sphere')
    );
    expect(offers).toHaveLength(1);
    expect(offers[0].requiresBonusAction).toBe(true);
    // Control has lapsed by the next round without a Talisman.
    expect(labels(controlled(false, 2)).some((l) => l.startsWith('Drive'))).toBe(false);
  });

  it('a foe that fails the DC 19 Dexterity save takes 8d10 Force damage', async () => {
    ones(); // save 1; 8d10 all 1s
    const r = await act(controlled(), { type: 'sphere_move', targetId: FOE });
    expect(r.narrative).toContain('grazes the Ogre for 8 Force damage');
    expect(foeEnt(r.newState)!.hp).toBe(52);
    expect(spherePos(r.newState, seed(), CORRIDOR_ID)).toEqual({ x: 6, y: ROW });
    expect(r.newState.characters.find((c) => c.id === 'pc-1')!.turn_actions.bonus_action_used).toBe(
      true
    );
  });

  it('reduced to 0 Hit Points, the foe is obliterated and the sphere takes its square', async () => {
    rolls(0, ...Array(8).fill(0.99)); // save 1; 8d10 = 80
    const r = await act(controlled(), { type: 'sphere_move', targetId: FOE });
    expect(r.narrative).toContain('obliterated');
    expect(r.newState.enemies_killed).toContain(FOE);
    expect(r.newState.combat_active).toBe(false);
    expect(spherePos(r.newState, seed(), CORRIDOR_ID)).toEqual({ x: 7, y: ROW });
  });

  it('a party member in its path must dodge too', async () => {
    // Bram stands between the sphere and the Ogre.
    const st = controlled();
    st.entities = st.entities!.map((e) => (e.id === 'pc-2' ? { ...e, pos: { x: 5, y: ROW } } : e));
    ones(); // Bram fails; 8 damage
    const r = await act(st, { type: 'sphere_move', targetId: FOE });
    expect(r.narrative).toContain('brushes Bram for 8 Force damage');
    expect(r.newState.characters.find((c) => c.id === 'pc-2')!.hp).toBe(22);
    expect(foeEnt(r.newState)!.hp).toBe(60);
  });

  it('with the Talisman, control carries into the next turn for a longer Magic-action move', async () => {
    const st = controlled(true, 2); // seized last round
    const offers = generateChoices(st, seed(), ctx).filter((c) => c.label.startsWith('Steer'));
    expect(offers).toHaveLength(1);
    ones();
    const r = await act(st, { type: 'sphere_move', targetId: FOE, talisman: true });
    expect(r.narrative).toContain('steers the sphere with the Talisman up to 60 feet');
    expect(foeEnt(r.newState)!.hp).toBe(52);
    expect(r.newState.annihilation_spheres?.[CORRIDOR_ID]?.controllerId).toBeUndefined();
  });
});
