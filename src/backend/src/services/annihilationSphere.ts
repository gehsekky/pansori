import type { ActionContext, ActionHandler } from './actions/types.js';
import type { Character, Enemy, GameState, GridPos, RoomObject, Seed } from '../types.js';
import {
  abilityMod,
  checkPenalty,
  rollConditionSave,
  rollDice,
  skillCheck,
} from './rulesEngine.js';
import { captureFoe, endFightIfCleared } from './actions/castSpell/itemEffects.js';
import {
  combatGridDims,
  commitCharacter,
  getEnemyById,
  hasSaveProficiency,
  wallObstacleCells,
} from './gameEngine.js';
import { distanceFeet, findPath } from './gridEngine.js';
import {
  hasExpertise,
  hasJackOfAllTrades,
  hasReliableTalent,
  hasSkillProficiency,
} from './multiclass.js';
import { legendaryResistInto, magicResistanceAdvantage } from './monsterSaves.js';
import { wornSaveBonus, wornSkillAdvantage } from './wornEffects.js';
import { applyDamage } from './damage.js';
import { applyDamageMultiplier } from './rulesEngine.js';
import { updatePcActor } from './actions/actor.js';

/**
 * SRD Sphere of Annihilation — a hole in the multiverse a campaign places in a
 * room (a `RoomObject` with `sphereOfAnnihilation`). In a fight, a PC within
 * 60 feet can take a Magic action to make a DC 25 Intelligence (Arcana) check:
 * on a success they control it until the start of their next turn, on a
 * failure it drifts 10 feet toward them. While in control they can take a Bonus
 * Action to drive it up to 5 × their Intelligence modifier feet (minimum 5)
 * toward a creature. A creature whose space it enters makes a DC 19 Dexterity
 * save or takes 8d10 Force damage; reduced to 0 Hit Points, it is obliterated.
 *
 * SRD Talisman of the Sphere — Advantage on the Arcana check, and a controller
 * who starts their turn in control can take a Magic action to move it
 * 10 + 10 × their Intelligence modifier feet, along any path.
 *
 * Simplifications: it's only handled in a fight; it moves toward a chosen
 * creature (not any direction), stopping at the first creature it touches (it
 * moves into that space only if the creature is obliterated); it blocks
 * movement but not sight; non-creature matter and portals aren't modeled.
 */
export const SPHERE_CONTROL_DC = 25;
export const SPHERE_TOUCH_DC = 19;
export const SPHERE_DAMAGE = '8d10';
export const SPHERE_REACH_FT = 60;
const DRIFT_FT = 10;

export function sphereObject(seed: Seed, roomId: string): RoomObject | undefined {
  return seed.rooms
    .find((r) => r.id === roomId)
    ?.objects?.find((o) => o.sphereOfAnnihilation && o.pos);
}

/** Where the room's sphere hovers now (undefined ⇒ the room has none). */
export function spherePos(st: GameState, seed: Seed, roomId: string): GridPos | undefined {
  const obj = sphereObject(seed, roomId);
  if (!obj) return undefined;
  return st.annihilation_spheres?.[roomId]?.pos ?? obj.pos;
}

/** The sphere's cell, which no creature walks into. */
export function sphereBlockedCells(st: GameState, seed: Seed, roomId: string): GridPos[] {
  const pos = spherePos(st, seed, roomId);
  return pos ? [pos] : [];
}

export function holdsTalisman(char: Character): boolean {
  const attuned = char.attuned_items ?? [];
  return char.inventory.some(
    (i) => i.id === 'talisman_of_the_sphere' && attuned.includes(i.instance_id)
  );
}

/** How far a controller drives the sphere: a Bonus Action, or the Talisman's Magic action. */
export function sphereMoveFt(char: Character, talisman: boolean): number {
  const mod = abilityMod(char.int);
  return talisman ? 10 + 10 * Math.max(0, mod) : Math.max(5, 5 * mod);
}

/**
 * What control `charId` holds this turn: 'bonus' the turn they seized it,
 * 'talisman' the next turn if they hold an attuned Talisman, else null.
 */
export function sphereControl(
  st: GameState,
  roomId: string,
  char: Character
): 'bonus' | 'talisman' | null {
  const s = st.annihilation_spheres?.[roomId];
  if (!s || s.controllerId !== char.id || s.controlRound === undefined) return null;
  const round = st.round ?? 1;
  if (s.controlRound === round) return 'bonus';
  if (s.controlRound === round - 1 && holdsTalisman(char)) return 'talisman';
  return null;
}

function setSphere(
  ctx: ActionContext,
  patch: Partial<{ pos: GridPos; controllerId?: string; controlRound?: number }>
) {
  const roomId = ctx.st.current_room;
  const pos = spherePos(ctx.st, ctx.seed, roomId);
  if (!pos) return;
  const cur = ctx.st.annihilation_spheres?.[roomId] ?? { pos };
  ctx.st = {
    ...ctx.st,
    annihilation_spheres: {
      ...(ctx.st.annihilation_spheres ?? {}),
      [roomId]: { ...cur, ...patch },
    },
  };
}

/** The cells the sphere passes through toward `to`, one square per step. */
function straightSteps(from: GridPos, to: GridPos, steps: number): GridPos[] {
  const out: GridPos[] = [];
  let cur = from;
  for (let i = 0; i < steps && (cur.x !== to.x || cur.y !== to.y); i++) {
    cur = { x: cur.x + Math.sign(to.x - cur.x), y: cur.y + Math.sign(to.y - cur.y) };
    out.push(cur);
  }
  return out;
}

/**
 * Move the sphere along `path` (cells after its current one). It stops at a
 * wall, at the first creature it touches (which saves or takes 8d10 Force), or
 * in the space of a creature it obliterates.
 */
function driveSphere(ctx: ActionContext, path: GridPos[]): string {
  const roomId = ctx.st.current_room;
  const blocked = new Set(
    [
      ...(ctx.seed.rooms.find((r) => r.id === roomId)?.obstacles ?? []),
      ...wallObstacleCells(ctx.st, roomId, 'movement'),
    ].map((p) => `${p.x},${p.y}`)
  );
  let pos = spherePos(ctx.st, ctx.seed, roomId)!;
  let note = '';
  for (const cell of path) {
    if (blocked.has(`${cell.x},${cell.y}`)) break;
    const ent = ctx.st.entities?.find((e) => e.hp > 0 && e.pos.x === cell.x && e.pos.y === cell.y);
    if (ent) {
      const res = touch(ctx, ent.id, ent.isEnemy);
      note += res.text;
      if (res.obliterated) pos = cell;
      break;
    }
    pos = cell;
  }
  setSphere(ctx, { pos });
  return note;
}

/** A creature the sphere touches: DC 19 Dexterity save or 8d10 Force damage. */
function touch(
  ctx: ActionContext,
  id: string,
  isEnemy: boolean
): { text: string; obliterated: boolean } {
  if (isEnemy) {
    const foe = getEnemyById(ctx.seed, id) as Enemy | undefined;
    const ent = ctx.st.entities?.find((e) => e.id === id && e.isEnemy);
    if (!foe || !ent) return { text: '', obliterated: false };
    const failed = legendaryResistInto(
      ctx,
      foe,
      rollConditionSave(
        'dex',
        foe.dex ?? 10,
        SPHERE_TOUCH_DC,
        false,
        1,
        0,
        ent.conditions,
        magicResistanceAdvantage(foe)
      )
    );
    if (!failed)
      return {
        text: ` The ${foe.name} lunges clear (DC ${SPHERE_TOUCH_DC} Dexterity save succeeded).`,
        obliterated: false,
      };
    const dmg = applyDamageMultiplier(rollDice(SPHERE_DAMAGE), 'force', foe).damage;
    if (dmg >= ent.hp) {
      const share = captureFoe(ctx, { ...foe, id });
      return {
        text: ` The sphere swallows the ${foe.name} — obliterated, leaving only what it carried (+${share} XP).`,
        obliterated: true,
      };
    }
    ctx.st = {
      ...ctx.st,
      entities: (ctx.st.entities ?? []).map((e) =>
        e.id === id && e.isEnemy ? { ...e, hp: e.hp - dmg } : e
      ),
    };
    return {
      text: ` The sphere grazes the ${foe.name} for ${dmg} Force damage.`,
      obliterated: false,
    };
  }
  // A party member (or the user) in its way.
  const isActor = ctx.actor.kind === 'pc' && ctx.actor.char.id === id;
  const pc =
    isActor && ctx.actor.kind === 'pc'
      ? ctx.actor.char
      : ctx.st.characters.find((c) => c.id === id);
  if (!pc) return { text: '', obliterated: false };
  const saved = !rollConditionSave(
    'dex',
    pc.dex,
    SPHERE_TOUCH_DC - wornSaveBonus(pc, 'dex', ctx.context.lootTable),
    hasSaveProficiency(pc, 'dex', ctx.context),
    pc,
    0,
    pc.conditions
  );
  if (saved)
    return {
      text: ` ${pc.name} throws themself aside (DC ${SPHERE_TOUCH_DC} Dexterity save succeeded).`,
      obliterated: false,
    };
  const res = applyDamage(pc, ctx.st, rollDice(SPHERE_DAMAGE), {
    damageType: 'force',
    context: ctx.context,
  });
  ctx.st = res.st;
  let after = res.char;
  let text = ` The sphere brushes ${pc.name} for ${res.amountDealt} Force damage.${res.concentrationNote}`;
  const obliterated = after.hp <= 0;
  if (obliterated) {
    after = { ...after, hp: 0, dead: true, stable: false, died_at_round: ctx.st.round ?? 1 };
    text = ` The sphere swallows ${pc.name} — obliterated, leaving only what they carried.`;
  }
  if (isActor) updatePcActor(ctx, after);
  else ctx.st = commitCharacter(ctx.st, after);
  if (obliterated) {
    ctx.st = {
      ...ctx.st,
      entities: (ctx.st.entities ?? []).map((e) =>
        e.id === id && !e.isEnemy ? { ...e, hp: 0 } : e
      ),
    };
  }
  return { text, obliterated };
}

/** `sphere_control`: a Magic action — DC 25 Intelligence (Arcana) to seize the sphere. */
export const handleSphereControl: ActionHandler<{ type: 'sphere_control' }> = (ctx) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only a character can reach for the sphere.' };
  if (!ctx.st.combat_active) return { rejected: 'The sphere is only contested in a fight.' };
  const char = ctx.actor.char;
  const roomId = ctx.st.current_room;
  const pos = spherePos(ctx.st, ctx.seed, roomId);
  if (!pos) return { rejected: 'There is no Sphere of Annihilation here.' };
  if (char.turn_actions.action_used)
    return { rejected: 'You have already used your action this turn.' };
  const me = ctx.st.entities?.find((e) => e.id === char.id)?.pos;
  if (!me || distanceFeet(me, pos) > SPHERE_REACH_FT) {
    return { rejected: `You must be within ${SPHERE_REACH_FT} feet of the sphere.` };
  }
  const talisman = holdsTalisman(char);
  const check = skillCheck(
    char.int,
    SPHERE_CONTROL_DC,
    hasSkillProficiency(char, 'Arcana'),
    char,
    false,
    hasExpertise(char, 'Arcana'),
    hasJackOfAllTrades(char),
    talisman || wornSkillAdvantage(char, 'Arcana'),
    char.species === 'halfling',
    hasReliableTalent(char),
    false,
    checkPenalty(char)
  );
  updatePcActor(ctx, { turn_actions: { ...char.turn_actions, action_used: true } });
  ctx.usedInitiative = true;
  const lead = `${char.name} reaches out with their will toward the Sphere of Annihilation (Arcana ${check.total} vs DC ${SPHERE_CONTROL_DC}${talisman ? ', with Advantage from the Talisman' : ''})`;
  if (check.success) {
    setSphere(ctx, { controllerId: char.id, controlRound: ctx.st.round ?? 1 });
    ctx.narrative = `${lead} — and it answers. ${char.name} controls the sphere until the start of their next turn.`;
    return;
  }
  const note = driveSphere(ctx, straightSteps(pos, me, DRIFT_FT / 5));
  ctx.narrative = `${lead} — it slips free and drifts ${DRIFT_FT} feet toward them.${note}`;
  endFightIfCleared(ctx);
};

/** `sphere_move`: drive a controlled sphere at a creature. */
export const handleSphereMove: ActionHandler<{
  type: 'sphere_move';
  targetId: string;
  talisman?: boolean;
}> = (ctx, action) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only a character can drive the sphere.' };
  const char = ctx.actor.char;
  const roomId = ctx.st.current_room;
  const pos = spherePos(ctx.st, ctx.seed, roomId);
  const control = sphereControl(ctx.st, roomId, char);
  if (!pos || !ctx.st.combat_active || !control)
    return { rejected: "You don't control the sphere." };
  const talisman = control === 'talisman';
  if (!!action.talisman !== talisman)
    return { rejected: "You can't move the sphere that way now." };
  if (talisman ? char.turn_actions.action_used : char.turn_actions.bonus_action_used) {
    return {
      rejected: talisman
        ? 'You have already used your action this turn.'
        : 'Bonus action already used this turn.',
    };
  }
  const target = ctx.st.entities?.find((e) => e.id === action.targetId && e.hp > 0);
  if (!target) return { rejected: 'Choose a creature to drive the sphere at.' };
  const moveFt = sphereMoveFt(char, talisman);
  let path: GridPos[];
  if (talisman) {
    // The Talisman's move needn't be straight: route around other creatures.
    const { w, h } = combatGridDims(roomId, ctx.seed, ctx.context);
    const others = (ctx.st.entities ?? [])
      .filter((e) => e.hp > 0 && e.id !== target.id)
      .map((e) => e.pos);
    const obstacles = [
      ...(ctx.seed.rooms.find((r) => r.id === roomId)?.obstacles ?? []),
      ...wallObstacleCells(ctx.st, roomId, 'movement'),
    ];
    path = (findPath(pos, target.pos, [...others, ...obstacles], w, h) ?? []).slice(0, moveFt / 5);
  } else {
    path = straightSteps(pos, target.pos, Math.floor(moveFt / 5));
  }
  updatePcActor(ctx, {
    turn_actions: talisman
      ? { ...char.turn_actions, action_used: true }
      : { ...char.turn_actions, bonus_action_used: true },
  });
  if (talisman) {
    ctx.usedInitiative = true;
    setSphere(ctx, { controlRound: undefined, controllerId: undefined });
  }
  const name = target.isEnemy
    ? `the ${getEnemyById(ctx.seed, target.id)?.name ?? 'creature'}`
    : (ctx.st.characters.find((c) => c.id === target.id)?.name ?? 'an ally');
  const note = driveSphere(ctx, path);
  const reached = !note && distanceFeet(spherePos(ctx.st, ctx.seed, roomId)!, target.pos) > 0;
  ctx.narrative = `${char.name} ${talisman ? 'steers the sphere with the Talisman' : 'drives the sphere'} up to ${moveFt} feet toward ${name}.${note}${reached ? ' It falls short.' : ''}`;
  endFightIfCleared(ctx);
};
