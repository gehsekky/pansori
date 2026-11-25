import type { Enemy, InventoryItem, LootItem } from '../../../types.js';
import {
  SHILLELAGH_WEAPON_IDS,
  abilityMod,
  applyDamageMultiplier,
  profBonus,
  rageDamageBonus,
  resolvePlayerAttack,
  rollCritical,
  rollCriticalGwf,
  rollDice,
  rollDiceGwf,
  sneakAttackDice,
  unarmedDamage,
} from '../../rulesEngine.js';
import {
  applyPartyLevelUps,
  dominatedDamageReSave,
  effectiveSpeed,
  endCombatState,
  enemyHpAfterDamage,
  getEnemyById,
  grantDarkOnesBlessing,
  isRoomCleared,
  pick,
  pushEntityAway,
  splitEncounterXp,
} from '../../gameEngine.js';
import { bestDamageType, rollItemHit, spendThrowCharge, thunderclap } from './weaponPowers.js';
import { brutalStrikeDice, brutalStrikeRiders, sunderedTag } from '../../barbarianFeatures.js';
import { consumeStrokeOfLuck, strokeOfLuckAvailable } from '../../strokeOfLuck.js';
import {
  divineStrikeDie,
  extraAttackCountForChar,
  getClassLevel,
  hasClass,
  peerlessSkillDie,
} from '../../multiclass.js';
import { enemyRef, fillEnemyTokens } from '../../narrative/enemyName.js';
import { enemySaveD20, legendaryResist, legendaryResistInto } from '../../monsterSaves.js';
import { hasInvocation, highestOpenSlot, isPactWeapon } from '../../invocations.js';
import {
  overcomeDefensesApplies,
  overwhelmingStrikeDamage,
  peerlessAimAvailable,
} from '../../feats.js';
import { primalStrikeDie, primalStrikeType } from '../../druidFeatures.js';
import type { ActionContext } from '../types.js';
import { SQUARE_SIZE } from '../../gridEngine.js';
import type { ToHitContext } from './toHit.js';
import { composeNow } from '../../narrative/compose.js';
import { fmt } from '../../narrativeFmt.js';
import { grantEnemyDrops } from '../enemyDrops.js';
import { hasFightingStyle } from '../../fightingStyle.js';
import { sizeRank } from '../../unarmedStrike.js';
import { updatePcActor } from '../actor.js';

/**
 * Bundles the per-attack resolved state that resolveOneAttack reads —
 * the target / weapon payload from `runPreattack` plus the to-hit
 * derivations from `computeToHitContext`. Computed once per attack
 * action and reused across the first attack + any Extra Attack
 * iterations so adv/disadv state stays stable across the loop.
 */
export interface AttackContext {
  target: Enemy;
  targetId: string;
  weaponItem: (LootItem & InventoryItem) | null;
  weaponDamage: string | null;
  isVersatile: boolean;
  weaponLabel: string;
  toHit: ToHitContext;
  /** SRD Heroic Inspiration / Lucky-RAW reroll plumbing — when set,
   *  resolveOneAttack passes this d20 to resolvePlayerAttack via
   *  `forceRoll1`. Caller is responsible for clearing the resource that
   *  granted the reroll BEFORE re-invoking, to prevent infinite-pause
   *  loops on a second miss. */
  forceD20?: number;
  /** Suppress the inline Stroke of Luck auto-rescue on a miss. Set on the
   *  first attack (and on reaction re-resolves) so the miss is offered to the
   *  player as an interactive reaction instead of auto-converted. */
  deferStrokeOfLuck?: boolean;
}

/**
 * Resolves one attack roll and applies it to enemy HP / narrative.
 * Returns true if the enemy was killed (so the caller can break early
 * from the Extra Attack loop). Mutates pc.char, ctx.st, ctx.narrative,
 * ctx.usedInitiative directly.
 *
 * Extracted from `attack/index.ts` (PR series 30) — was a ~615-line
 * closure capturing ~20 outer-scope variables. Behavior is unchanged;
 * the captures are now explicit fields on `AttackContext`.
 */
export function resolveOneAttack(
  ctx: ActionContext,
  atkCtx: AttackContext,
  label: string
): boolean {
  if (ctx.actor.kind !== 'pc') return false;
  const pc = ctx.actor;
  const { target, targetId, weaponItem, weaponDamage, isVersatile, weaponLabel, toHit } = atkCtx;
  // SRD Hammer of Thunderbolts — every throw spends a charge (an Extra Attack
  // throw with none left is lost).
  const hammerThrow = spendThrowCharge(ctx, weaponItem, targetId);
  if (hammerThrow.blocked) {
    ctx.narrative += ` ${hammerThrow.blocked}`;
    return false;
  }
  const {
    weaponProficient,
    advantage,
    disadvantage,
    disadvNote,
    noProfNote,
    coverAcBonus,
    autoCritOnHit,
    critThresh,
    sacredWeaponBonus,
    totalAttackBonus,
    features,
    isRaging,
  } = toHit;

  // SRD Barbarian Brutal Strike (L9): while Reckless, a pre-committed rider
  // forgoes the Reckless advantage on one STR melee attack that isn't at
  // disadvantage; on a hit it deals +1d10 (weapon's type) and applies the
  // chosen effect. `effectiveAdvantage` drops the advantage for this swing.
  const brutalRiders = brutalStrikeRiders(pc.char.turn_actions.brutal_strike_pending);
  const brutalStrikeApplies =
    brutalRiders.length > 0 &&
    getClassLevel(pc.char, 'barbarian') >= 9 &&
    !!pc.char.turn_actions.reckless &&
    weaponItem?.range !== 'ranged' &&
    !disadvantage;
  const effectiveAdvantage = brutalStrikeApplies ? false : advantage;

  // SRD Slow — slowed creature takes -2 AC. Read the live target
  // entity (target.ac comes from the seed template; the slowed flag
  // lives on the grid entity). Stacks with cover (RAW: penalties +
  // bonuses are additive).
  const targetEntForSlow = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
  const slowedAcPenalty = targetEntForSlow?.conditions.includes('slowed') ? 2 : 0;
  const effectiveEnemyAc = target.ac + coverAcBonus - slowedAcPenalty;
  // SRD Fighting Style: Great Weapon Fighting — applies to a two-handed melee
  // weapon (a heavy two-handed weapon, or a versatile weapon used two-handed).
  const gwfApplies =
    !!weaponItem &&
    weaponItem.range !== 'ranged' &&
    hasFightingStyle(pc.char, 'great_weapon') &&
    (isVersatile || weaponItem.heavy === true);
  const rollWeaponDmg = gwfApplies ? rollDiceGwf : rollDice;
  const rollWeaponCrit = gwfApplies ? rollCriticalGwf : rollCritical;
  // SRD Shillelagh — while active on a held Club/Quarterstaff, the attack +
  // damage rolls use the caster's spellcasting ability instead of STR (and never
  // Finesse/ranged). The scaling die was already swapped in by runPreattack; here
  // we swap the ability by feeding the casting score as the STR slot.
  const shillelaghApplies =
    !!pc.char.shillelagh &&
    !!weaponItem &&
    (SHILLELAGH_WEAPON_IDS as readonly string[]).includes(weaponItem.id);
  const castScore = shillelaghApplies
    ? ((pc.char[pc.char.shillelagh!.ability] as number) ?? 10)
    : 0;
  // SRD Pact of the Blade — the bonded weapon may use CHA for its attack and
  // damage rolls instead of STR / DEX (taken when it's better).
  const pactWeapon = isPactWeapon(pc.char, weaponItem);
  const normalMod =
    weaponItem?.range === 'ranged'
      ? abilityMod(pc.char.dex)
      : weaponItem?.finesse
        ? Math.max(abilityMod(pc.char.str), abilityMod(pc.char.dex))
        : abilityMod(pc.char.str);
  const pactCha = pactWeapon && !shillelaghApplies && abilityMod(pc.char.cha) > normalMod;
  const atkPlayer = shillelaghApplies
    ? { str: castScore, dex: castScore, level: pc.char.level, worn_traits: pc.char.worn_traits }
    : pactCha
      ? {
          str: pc.char.cha,
          dex: pc.char.cha,
          level: pc.char.level,
          worn_traits: pc.char.worn_traits,
        }
      : {
          str: pc.char.str,
          dex: pc.char.dex,
          level: pc.char.level,
          worn_traits: pc.char.worn_traits,
        };
  const atk = resolvePlayerAttack(
    atkPlayer,
    weaponDamage,
    effectiveEnemyAc,
    shillelaghApplies || pactCha ? false : (weaponItem?.finesse ?? false),
    disadvantage,
    effectiveAdvantage,
    weaponProficient,
    weaponItem?.range === 'ranged',
    critThresh,
    totalAttackBonus,
    pc.char.species === 'halfling',
    atkCtx.forceD20,
    gwfApplies
  );
  // Side-channel for callers: stash the attack result on ctx so the
  // outer attack/index.ts orchestrator can detect hit/miss without
  // changing the function's return shape (still `boolean killed`).
  ctx.lastAttackResult = {
    hit: atk.hit,
    fumble: atk.fumble,
    critical: atk.critical,
    d20: atk.roll,
    total: atk.total,
    atkMod: atk.atkMod,
    prof: atk.prof,
    attackBonus: totalAttackBonus,
    targetAc: effectiveEnemyAc,
  };
  // Bardic Inspiration consumption on attack roll (SRD). If
  // a stashed BI die exists, roll it and add to total. If that turns a
  // miss into a hit, atk.hit flips AND we need to roll damage
  // (resolvePlayerAttack returned 0 damage on the original miss).
  let biNote = '';
  if (pc.char.bardic_inspiration_die && !atk.fumble) {
    const biRoll = rollDice(`1${pc.char.bardic_inspiration_die}`);
    atk.total += biRoll;
    const newHit = atk.roll === 20 || atk.total >= effectiveEnemyAc;
    if (!atk.hit && newHit) {
      atk.hit = true;
      atk.damage = Math.max(1, rollWeaponDmg(weaponDamage ?? '1d4') + atk.atkMod);
    }
    biNote = ` ✦ Bardic Inspiration: +${biRoll} (${pc.char.bardic_inspiration_die})`;
    updatePcActor(ctx, { bardic_inspiration_die: undefined });
  }
  // Bless (SRD): +1d4 to attack rolls. Same miss-to-hit
  // damage-roll concern as BI above.
  let blessNote = '';
  if ((pc.char.conditions ?? []).includes('blessed') && !atk.fumble) {
    const blessRoll = rollDice('1d4');
    atk.total += blessRoll;
    const newHit = atk.roll === 20 || atk.total >= effectiveEnemyAc;
    if (!atk.hit && newHit) {
      atk.hit = true;
      atk.damage = Math.max(1, rollWeaponDmg(weaponDamage ?? '1d4') + atk.atkMod);
    }
    blessNote = ` ✦ Bless: +${blessRoll} (1d4)`;
  }
  // SRD Bane: -1d4 to attack rolls. Mirror of Bless, opposite sign.
  // A hit-becomes-miss on subtraction stays a hit (RAW: the d20
  // value alone settled it; this just shifts the total down).
  let baneNote = '';
  if ((pc.char.conditions ?? []).includes('baned') && !atk.fumble) {
    const baneRoll = rollDice('1d4');
    atk.total -= baneRoll;
    // Hit-to-miss on a non-natural-20: re-check the threshold and
    // zero out damage if the subtraction drops below AC.
    if (atk.hit && atk.roll !== 20 && atk.total < effectiveEnemyAc) {
      atk.hit = false;
      atk.damage = 0;
    }
    baneNote = ` ☠ Bane: -${baneRoll} (1d4)`;
  }
  // SRD Rogue Stroke of Luck (L20) — if the attack (still) missed, turn the die
  // into a natural 20: an auto-hit and a critical. A nat 20 always hits, so it
  // always rescues a miss (including a fumble). Once per short/long rest.
  let strokeNote = '';
  if (!atk.hit && !atkCtx.deferStrokeOfLuck && strokeOfLuckAvailable(pc.char)) {
    atk.total = 20 + (atk.total - atk.roll);
    atk.roll = 20;
    atk.fumble = false;
    atk.hit = true;
    atk.critical = true;
    if (weaponDamage) atk.damage = Math.max(1, rollWeaponCrit(weaponDamage) + atk.atkMod);
    updatePcActor(ctx, consumeStrokeOfLuck(pc.char));
    strokeNote = ' ✦ Stroke of Luck — a natural 20!';
  }
  // SRD Bard Peerless Skill (Lore L14) — if the attack (still) missed, add a
  // rolled Bardic Inspiration die; if it now meets AC it's a hit and a BI use
  // is spent. A still-miss refunds the use (no decrement). After Bless/Bane so
  // those passive shifts settle first.
  let peerlessNote = '';
  if (!atk.hit && !atk.fumble) {
    const peerlessRoll = peerlessSkillDie(pc.char);
    if (peerlessRoll > 0 && atk.total + peerlessRoll >= effectiveEnemyAc) {
      atk.total += peerlessRoll;
      atk.hit = true;
      atk.damage = Math.max(1, rollWeaponDmg(weaponDamage ?? '1d4') + atk.atkMod);
      const biUsesP = pc.char.class_resource_uses?.bardic_inspiration ?? abilityMod(pc.char.cha);
      updatePcActor(ctx, {
        class_resource_uses: {
          ...(pc.char.class_resource_uses ?? {}),
          bardic_inspiration: Math.max(0, biUsesP - 1),
        },
      });
      peerlessNote = ` ✦ Peerless Skill: +${peerlessRoll} — a hit!`;
    }
  }
  // SRD Boon of Combat Prowess — Peerless Aim: if the attack still missed (a
  // Nat 1 is still a miss, so it rescues fumbles too), turn it into a hit. No
  // roll — it auto-succeeds; a hit, not a crit. Once per turn. Runs last so it
  // only spends when the cheaper rescues (Stroke of Luck, Peerless Skill)
  // couldn't save the swing.
  let peerlessAimNote = '';
  if (!atk.hit && peerlessAimAvailable(pc.char)) {
    atk.hit = true;
    atk.fumble = false;
    atk.damage = Math.max(1, rollWeaponDmg(weaponDamage ?? '1d4') + atk.atkMod);
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, peerless_aim_used: true },
    });
    peerlessAimNote = ' ✦ Peerless Aim — a miss becomes a hit!';
  }
  // Brutal Strike: the chosen swing is now resolving — consume the rider
  // (the advantage was already forgone above) regardless of hit/miss.
  let brutalNote = '';
  if (brutalStrikeApplies) {
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, brutal_strike_pending: undefined },
    });
    brutalNote = ' 💥 Brutal Strike (advantage forgone)';
  }
  // ── SRD Parry (enemy reaction) ──────────────────────────────────────────
  // Bandit Captain / Gladiator: when hit by a melee attack roll while holding a
  // weapon, the creature adds its proficiency bonus to AC against that attack
  // (parryBonus — +2 Bandit Captain, +3 Gladiator; default 2), possibly turning
  // the hit into a miss. AI-spent — only when the bonus would actually flip THIS
  // hit to a miss, once per round (a Nat 20 always hits, so it can't be
  // parried). Runs after every miss-to-hit rescue so the final hit status is
  // settled. Melee only; unarmed strikes count (range undefined).
  let parryNote = '';
  const parryBonus = target.parryBonus ?? 2;
  if (
    atk.hit &&
    atk.roll !== 20 &&
    target.parry &&
    weaponItem?.range !== 'ranged' &&
    atk.total < effectiveEnemyAc + parryBonus
  ) {
    const parryEnt = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
    // With a grid, gate on the entity's once-per-round reaction; without one
    // (entity-less combat), allow the parry but there's nothing to track.
    if (!ctx.st.entities || (parryEnt && !parryEnt.reaction_used)) {
      atk.hit = false;
      atk.damage = 0;
      if (ctx.st.entities) {
        ctx.st = {
          ...ctx.st,
          entities: ctx.st.entities.map((e) =>
            e.id === targetId && e.isEnemy ? { ...e, reaction_used: true } : e
          ),
        };
      }
      parryNote = ` 🛡 Parry — ${target.name} deflects the blow (+${parryBonus} AC → ${effectiveEnemyAc + parryBonus})`;
    }
  }
  // SRD Paralyzed / Unconscious — a hit from within 5 ft is a Critical Hit.
  const isCrit = atk.critical || (autoCritOnHit && atk.hit);
  let baseHit = weaponDamage
    ? isCrit && !atk.critical
      ? Math.max(1, rollWeaponCrit(weaponDamage) + atk.atkMod)
      : atk.damage
    : Math.max(1, unarmedDamage(pc.char.str));

  // SRD Savage Attacker origin feat — once per turn, on a
  // weapon-damage hit, reroll the damage and use the higher total.
  // Gates on `turn_actions.savage_attacker_used` to enforce the
  // once-per-turn limit across Extra Attack / two-weapon sequences.
  // Unarmed strikes don't carry a `weaponDamage` expression, so
  // they're excluded (RAW: feat reads "weapon's damage roll").
  if (
    atk.hit &&
    weaponDamage &&
    (pc.char.feats ?? []).includes('savage_attacker') &&
    !pc.char.turn_actions.savage_attacker_used
  ) {
    const reroll = isCrit
      ? Math.max(1, rollWeaponCrit(weaponDamage) + atk.atkMod)
      : Math.max(1, rollWeaponDmg(weaponDamage) + atk.atkMod);
    if (reroll > baseHit) baseHit = reroll;
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, savage_attacker_used: true },
    });
  }
  // SRD Enlarge/Reduce — a weapon attack by an Enlarged creature deals +1d4;
  // a Reduced creature deals -1d4 (floored at 1). Unarmed strikes count as
  // weapon attacks for this; only skipped when there's no damage at all.
  let enlargeReduceNote = '';
  if (atk.hit) {
    if (pc.char.conditions?.includes('enlarged')) {
      const bonus = rollDice('1d4');
      baseHit += bonus;
      enlargeReduceNote = ` +${bonus} (Enlarged)`;
    } else if (pc.char.conditions?.includes('reduced')) {
      const penalty = rollDice('1d4');
      baseHit = Math.max(1, baseHit - penalty);
      enlargeReduceNote = ` -${penalty} (Reduced)`;
    }
  }
  // Magic weapons — flat +N to weapon damage on a hit (the matching +N to the
  // attack roll is folded into totalAttackBonus in toHit.ts). Weapon attacks
  // only. Combines a magic weapon's intrinsic `magicBonus` with the Magic Weapon
  // spell's temporary `weapon_enhancement`.
  let magicWeaponNote = '';
  const weaponMagicBonus = weaponItem
    ? (pc.char.weapon_enhancement ?? 0) + (weaponItem.magicBonus ?? 0)
    : 0;
  if (atk.hit && weaponMagicBonus > 0) {
    baseHit += weaponMagicBonus;
    magicWeaponNote = ` +${weaponMagicBonus} (magic)`;
  }
  // SRD Bracers of Archery — +2 damage with a Longbow or Shortbow.
  const wornWeaponDmg = weaponItem
    ? (pc.char.worn_traits?.weaponBonuses ?? [])
        .filter((b) => b.weapons.some((w) => weaponItem.id.includes(w)))
        .reduce((sum, b) => sum + b.damage, 0)
    : 0;
  if (atk.hit && wornWeaponDmg > 0) {
    baseHit += wornWeaponDmg;
    magicWeaponNote += ` +${wornWeaponDmg} (bracers)`;
  }
  // SRD Demon Armor — +1 to the damage of a clawed Unarmed Strike.
  const claws = !weaponItem ? pc.char.worn_traits?.clawedUnarmed : undefined;
  if (atk.hit && claws?.bonus && weaponDamage) {
    baseHit += claws.bonus;
    magicWeaponNote += ` +${claws.bonus} (Demon Armor claws)`;
  }
  const versatileNote = isVersatile ? ' (versatile)' : '';
  const coverNote = coverAcBonus > 0 ? ` +${coverAcBonus} cover` : '';
  const bonusNote = totalAttackBonus > 0 ? ` +${totalAttackBonus} bonus` : '';
  const atkNote =
    ' ' +
    fmt.note(
      `(${label}d20 ${atk.roll}+${atk.atkMod} ${atk.atkStat}+${atk.prof} prof${bonusNote} = ${atk.total} vs AC ${effectiveEnemyAc}${coverNote}${disadvNote}${versatileNote})${noProfNote}${biNote}${blessNote}${baneNote}${strokeNote}${peerlessNote}${peerlessAimNote}${brutalNote}${parryNote}${enlargeReduceNote}${magicWeaponNote}`
    );

  if (atk.fumble) {
    // SRD — a Nat 1 on a d20 grants Heroic Inspiration. Failure
    // becomes the seed of next turn's success.
    const bonuses: { label: string }[] = [];
    if (!pc.char.inspiration) {
      updatePcActor(ctx, { inspiration: true });
      // Inspiration grant is conceptually a narrative aside, not a
      // mechanical bracket — but routing it through bonuses keeps
      // LLM input free of the ✦ symbol and keeps the composer as
      // the single source of fragment prose.
      bonuses.push({ label: `✦ Heroic Inspiration granted (${pc.char.name}).` });
    }
    composeNow(ctx, {
      kind: 'attack_miss',
      attackerId: pc.char.id,
      attackerName: pc.char.name,
      target,
      weaponLabel,
      toHit: atk.total,
      targetAc: target.ac,
      atkNote,
      reason: 'fumble',
      bonuses,
    });
    return false;
  }
  if (!atk.hit) {
    const bonuses: { label: string }[] = [];
    // SRD Fighter L13 — Studied Attacks. On miss, mark the target
    // so this Fighter's next attack against them has advantage.
    if (hasClass(pc.char, 'fighter') && getClassLevel(pc.char, 'fighter') >= 13) {
      const tag = `studied_by_${pc.char.id}`;
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== tag), tag],
              }
            : e
        ),
      };
      bonuses.push({
        label: `Studied Attacks: advantage on next attack vs ${target.name}`,
      });
    }
    // SRD Graze weapon mastery (greatsword, glaive) — even on a
    // miss, deal STR mod damage (DEX for Finesse weapons). Floor at 0.
    if (
      weaponItem?.mastery === 'graze' &&
      (pc.char.weapon_masteries ?? []).includes(weaponItem.id)
    ) {
      const grazeMod = pactCha
        ? abilityMod(pc.char.cha)
        : weaponItem.finesse
          ? abilityMod(pc.char.dex)
          : abilityMod(pc.char.str);
      const grazeDmg = Math.max(0, grazeMod);
      if (grazeDmg > 0) {
        const grazedHp = Math.max(0, target.hp - grazeDmg);
        ctx.st = {
          ...ctx.st,
          entities: (ctx.st.entities ?? []).map((e) =>
            e.id === targetId && e.isEnemy ? { ...e, hp: grazedHp } : e
          ),
        };
        bonuses.push({
          label: `Graze: ${target.name} still takes ${fmt.dmg(grazeDmg)} damage from the swing.`,
        });
      }
    }
    composeNow(ctx, {
      kind: 'attack_miss',
      attackerId: pc.char.id,
      attackerName: pc.char.name,
      target,
      weaponLabel,
      toHit: atk.total,
      targetAc: target.ac,
      atkNote,
      bonuses,
    });
    return false;
  }

  // ── Hit ──────────────────────────────────────────────────────────────
  // Sneak Attack (SRD 5.2.1 — Rogue): once per turn, on a hit, with
  // either advantage on the attack OR an ally within 5 ft of the target
  // (and you don't have disadvantage). Weapon must be Finesse or Ranged.
  // Multiclass: gate on `hasClass(char, 'rogue')` so a Fighter 5 /
  // Rogue 2 actually gets Sneak Attack (the `features` array reads
  // only the PC's PRIMARY class). Dice scale below uses
  // `getClassLevel(char, 'rogue')` for the same reason.
  let sneakDmg = 0;
  if (hasClass(pc.char, 'rogue') && !pc.char.turn_actions.sneak_attack_used) {
    const isFinesseOrRanged = (weaponItem?.finesse ?? false) || weaponItem?.range === 'ranged';
    let allyAdjacent = false;
    if (ctx.st.entities) {
      const targetEnt = ctx.st.entities.find((e) => e.id === targetId && e.isEnemy);
      if (targetEnt) {
        allyAdjacent = ctx.st.entities.some(
          (e) =>
            !e.isEnemy &&
            e.id !== pc.char.id &&
            e.hp > 0 &&
            Math.max(Math.abs(e.pos.x - targetEnt.pos.x), Math.abs(e.pos.y - targetEnt.pos.y)) <= 1
        );
      }
    } else {
      allyAdjacent = ctx.st.characters.some((c) => !c.dead && c.id !== pc.char.id);
    }
    const hasAdv = advantage && !disadvantage;
    const triggers = (hasAdv || allyAdjacent) && !disadvantage;
    if (isFinesseOrRanged && triggers) {
      const saExpr = sneakAttackDice(getClassLevel(pc.char, 'rogue'));
      sneakDmg = isCrit ? rollCritical(saExpr) : rollDice(saExpr);
      // SRD Cunning Strike: if the player pre-committed an effect,
      // subtract one die from the SA roll (average 3.5 on 1d6).
      if (pc.char.turn_actions.cunning_strike_pending) {
        sneakDmg = Math.max(0, sneakDmg - rollDice('1d6'));
      }
      // SRD 5.2.1 — once per turn. Mark spent so Extra Attack /
      // two-weapon follow-up attacks don't re-trigger SA.
      updatePcActor(ctx, {
        turn_actions: { ...pc.char.turn_actions, sneak_attack_used: true },
      });
    }
  }

  const rageBonus =
    features.includes('rage') && isRaging && atk.atkStat === 'STR'
      ? rageDamageBonus(pc.char.level)
      : 0;

  // SRD Ranger Hunter's Mark — +1d6 Force on a hit against the marked target;
  // the die becomes d10 at Ranger L20 (Foe Slayer). Doubled on a crit.
  const huntersMarkDie = getClassLevel(pc.char, 'ranger') >= 20 ? '1d10' : '1d6';
  const huntersMarkDmg =
    atk.hit && pc.char.hunters_mark_target_id === targetId
      ? isCrit
        ? rollCritical(huntersMarkDie)
        : rollDice(huntersMarkDie)
      : 0;

  // SRD Hex (Warlock) — +1d6 Necrotic on a hit against the hexed target (doubled
  // on a crit). Mirrors Hunter's Mark; folded into rawDmg below.
  const hexDmg =
    atk.hit && pc.char.hex_target_id === targetId
      ? isCrit
        ? rollCritical('1d6')
        : rollDice('1d6')
      : 0;

  // ── Divine Smite (SRD) ─────────────────────────────────────
  // Pre-buff from the bonus-action `divine_smite_spell` cast.
  // Consumes `divine_smite_dice` on the next weapon hit and rolls
  // that many d8 radiant. Crit doubles the dice per RAW
  // ("you can roll the spell's damage dice twice and add them
  // together" — SRD Divine Smite).
  let smiteDmg = 0;
  let smiteDice = 0;
  if ((pc.char.divine_smite_dice ?? 0) > 0 && (weaponItem || hasClass(pc.char, 'monk'))) {
    smiteDice = pc.char.divine_smite_dice!;
    const expr = `${smiteDice}d8`;
    smiteDmg = isCrit ? rollCritical(expr) : rollDice(expr);
    pc.char.divine_smite_dice = undefined;
  }

  // ── Improved Divine Smite (Paladin L11+) ────────────────────────
  // Passive radiant rider: every melee-weapon hit adds 1d8 radiant.
  // (No interaction with the spell version — both stack RAW. Crit
  // doubles the d8.) RAW restricts to Melee Weapon only — ranged
  // attacks don't qualify; the spell version DOES allow ranged so
  // the gating differs between the two.
  let improvedSmiteDmg = 0;
  if (
    hasClass(pc.char, 'paladin') &&
    getClassLevel(pc.char, 'paladin') >= 11 &&
    weaponItem &&
    weaponItem.range !== 'ranged'
  ) {
    improvedSmiteDmg = isCrit ? rollCritical('1d8') : rollDice('1d8');
  }

  // ── Cleric Divine Strike (Blessed Strikes, L7 / 2d8 at L14) ─────────────
  // Once per turn, a weapon hit deals an extra 1d8 (2d8 at L14) radiant. Rides
  // on top of the weapon multiplier like the Smite riders. Once-per-turn via
  // turn_actions.divine_strike_used.
  let divineStrikeDmg = 0;
  const dsDie = divineStrikeDie(pc.char);
  if (dsDie && weaponItem && atk.hit && !pc.char.turn_actions.divine_strike_used) {
    divineStrikeDmg = isCrit ? rollCritical(dsDie) : rollDice(dsDie);
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, divine_strike_used: true },
    });
  }

  // Brutal Strike +1d10 (2d10 at L17 — Improved Brutal Strike), the weapon's
  // damage type, so it rides inside rawDmg and shares the weapon's resistance/
  // vulnerability multiplier. Doubled on a crit like the rest of the attack's
  // dice. Plain dice — GWF only rerolls the weapon's own dice, not this rider.
  const brutalDice = brutalStrikeDice(pc.char);
  const brutalStrikeDmg =
    brutalStrikeApplies && atk.hit ? (isCrit ? rollCritical(brutalDice) : rollDice(brutalDice)) : 0;
  // SRD Boon of Irresistible Offense — Overwhelming Strike: on a natural 20,
  // add flat extra damage (the attack's type) equal to the boosted ability
  // score. Folded into rawDmg so it shares the weapon's damage type and its
  // (Overcome-Defenses-adjusted) resistance treatment; it is not crit-doubled
  // (the dice were already doubled above).
  const overwhelmingStrikeDmg = atk.hit ? overwhelmingStrikeDamage(pc.char, atk.roll) : 0;

  // ── SRD per-attack weapon riders (Divine Favor + the smites) ────────────
  // Divine Favor: a persistent rider that adds its dice to EVERY weapon hit for
  // the duration. The smites (Searing/Shining/Ensnaring) arm the NEXT melee hit.
  // Both ride on top of the weapon multiplier (like the radiant Smite riders).
  let weaponRiderDmg = 0;
  const weaponRider = pc.char.weapon_rider;
  if (weaponRider && atk.hit && weaponItem) {
    weaponRiderDmg = isCrit ? rollCritical(weaponRider.dice) : rollDice(weaponRider.dice);
  }
  const pendingSmite = pc.char.pending_smite;
  const smiteHits = !!pendingSmite && atk.hit && !!weaponItem && weaponItem.range !== 'ranged';
  let smiteRiderDmg = 0;
  if (smiteHits && pendingSmite?.dice) {
    smiteRiderDmg = isCrit ? rollCritical(pendingSmite.dice) : rollDice(pendingSmite.dice);
  }

  // SRD Eldritch Smite — armed: on this pact-weapon hit spend a Pact Magic
  // slot for 1d8 Force + 1d8 per slot level (and Prone, below). Once per turn.
  let eldritchSmiteDmg = 0;
  let eldritchSmiteExpr = '';
  if (pactWeapon && atk.hit && pc.char.turn_actions.eldritch_smite_armed) {
    const slot = highestOpenSlot(pc.char);
    if (slot > 0) {
      eldritchSmiteExpr = `${1 + slot}d8`;
      eldritchSmiteDmg = isCrit ? rollCritical(eldritchSmiteExpr) : rollDice(eldritchSmiteExpr);
      updatePcActor(ctx, {
        spell_slots_used: {
          ...(pc.char.spell_slots_used ?? {}),
          [slot]: (pc.char.spell_slots_used?.[slot] ?? 0) + 1,
        },
        turn_actions: {
          ...pc.char.turn_actions,
          eldritch_smite_armed: false,
          eldritch_smite_used: true,
        },
      });
    }
  }
  // SRD Elemental Fury (Primal Strike) — once per turn, a weapon or beast-form
  // hit deals +1d8 (2d8 at L15) Cold, Fire, Lightning or Thunder; the type is
  // picked to beat the target's defenses (`primalStrikeType`).
  let primalStrikeDmg = 0;
  let primalStrikeLabel = '';
  const psDie = primalStrikeDie(pc.char);
  if (
    psDie &&
    atk.hit &&
    (weaponItem || pc.char.conditions.includes('wild_shaped')) &&
    !pc.char.turn_actions.primal_strike_used
  ) {
    const psType = primalStrikeType(target);
    const rolled = isCrit ? rollCritical(psDie) : rollDice(psDie);
    primalStrikeDmg = applyDamageMultiplier(rolled, psType, target).damage;
    primalStrikeLabel = `Primal Strike ${psDie}${isCrit ? ' (crit)' : ''}: +${primalStrikeDmg} ${psType}`;
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, primal_strike_used: true },
    });
  }
  // SRD Lifedrinker — once per turn, a pact-weapon hit deals +1d6 Necrotic.
  // (Spending a Hit Point Die to heal is not offered — simplification.)
  let lifedrinkerDmg = 0;
  if (
    pactWeapon &&
    atk.hit &&
    hasInvocation(pc.char, 'lifedrinker') &&
    !pc.char.turn_actions.lifedrinker_used
  ) {
    lifedrinkerDmg = isCrit ? rollCritical('1d6') : rollDice('1d6');
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, lifedrinker_used: true },
    });
  }

  // SRD magic weapon riders (Vicious Weapon, Flame Tongue, Dragon / Giant
  // Slayer, Mace of Disruption, Sun Blade, Holy Avenger, …) and the activated
  // weapons' armed powers, rider saves and natural-20 death effects: extra
  // damage on a hit, doubled on a Critical Hit (an `onCrit` rider fires only on
  // a 20, flat). See weaponPowers.ts.
  const itemHit = rollItemHit(ctx, {
    weaponItem,
    target,
    targetId,
    isCrit,
    natural20: atk.roll === 20,
    curHp: ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy)?.hp ?? target.hp,
  });
  const itemRiderDmg = itemHit.dmg;
  const itemRiderLabels = itemHit.labels;

  const rawDmg =
    baseHit +
    sneakDmg +
    rageBonus +
    brutalStrikeDmg +
    huntersMarkDmg +
    hexDmg +
    overwhelmingStrikeDmg;
  // SRD Monk Empowered Strikes (L6) — unarmed strikes can deal Force damage.
  // pansori auto-picks Force (it bypasses most resistances); only when unarmed
  // (no weaponItem). Otherwise the weapon's own type stands.
  const empoweredStrikes = !weaponItem && getClassLevel(pc.char, 'monk') >= 6;
  const effectiveDamageType =
    bestDamageType(weaponItem, target) ??
    (empoweredStrikes ? 'force' : claws && weaponDamage ? claws.damageType : undefined);
  // SRD Boon of Irresistible Offense — Overcome Defenses: B/P/S damage ignores
  // Resistance (Immunity / Vulnerability still apply).
  // SRD Vorpal Sword ignores Resistance to Slashing the same way.
  const overcomeResist =
    overcomeDefensesApplies(pc.char, effectiveDamageType) ||
    (!!weaponItem?.ignoresResistance && weaponItem.ignoresResistance === effectiveDamageType);
  // The attack counts as magical — bypassing nonmagical-only resistance — when it
  // comes from a +N / Magic Weapon-buffed weapon or monk Empowered Strikes.
  // A named magic weapon (riders listed, even none — Weapon of Warning) is magical too.
  const magicalAttack = weaponMagicBonus > 0 || empoweredStrikes || !!weaponItem?.magicRiders;
  const { damage: finalDmg, note: dmgNote } = applyDamageMultiplier(
    rawDmg,
    effectiveDamageType,
    target,
    { ignoreResistance: overcomeResist, magical: magicalAttack }
  );
  // Radiant damage rides on top of the weapon multiplier (a creature
  // resistant to the weapon's damage type still takes full radiant).
  // RAW radiant-resistant creatures would halve this too — TODO:
  // separate multiplier check for radiant.
  const radiantRider = smiteDmg + improvedSmiteDmg + divineStrikeDmg;
  // Divine Favor / smite riders also ride on top of the weapon multiplier (same
  // resistance simplification as the radiant riders above).
  const spellWeaponRider =
    weaponRiderDmg +
    smiteRiderDmg +
    eldritchSmiteDmg +
    lifedrinkerDmg +
    primalStrikeDmg +
    itemRiderDmg;
  const totalDmg = finalDmg + radiantRider + spellWeaponRider;
  const enemyEnt = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
  const curEnemyHp = enemyEnt?.hp ?? 0;
  // SRD enemy temp HP — currently only set by Polymorph. Absorb
  // damage into temp_hp first, then into hp. When temp_hp depletes,
  // the polymorph form drops automatically (cleared below at the
  // state-update site).
  const curEnemyTempHp = enemyEnt?.temp_hp ?? 0;
  const tempHpAbsorbed = Math.min(totalDmg, curEnemyTempHp);
  const damageToHp = totalDmg - tempHpAbsorbed;
  const newEnemyTempHp = curEnemyTempHp - tempHpAbsorbed;
  const polymorphFormDrops = enemyEnt?.polymorph_state && newEnemyTempHp <= 0;
  // Central enemy-damage floor — Undead Fortitude (Zombie) can avert a
  // drop to 0 here. A no-op for every non-undead target. The weapon's
  // damage type + the real crit flag feed the Radiant/Crit exemptions.
  const { hp: newEnemyHp, note: fortitudeNote } = enemyHpAfterDamage(
    target,
    curEnemyHp,
    damageToHp,
    { damageType: effectiveDamageType, isCrit }
  );

  const hitBonuses: { label: string }[] = [];
  if (sacredWeaponBonus > 0) {
    hitBonuses.push({ label: `Sacred Weapon: +${sacredWeaponBonus} to hit` });
  }
  if (sneakDmg > 0) {
    const saExpr = sneakAttackDice(getClassLevel(pc.char, 'rogue'));
    const saLabel = isCrit ? `${parseInt(saExpr) * 2}d6 (crit)` : saExpr;
    hitBonuses.push({ label: `Sneak Attack ${saLabel}: +${sneakDmg}` });
  }
  if (huntersMarkDmg > 0) {
    hitBonuses.push({ label: `Hunter's Mark ${huntersMarkDie}: +${huntersMarkDmg} force` });
  }
  if (hexDmg > 0) {
    hitBonuses.push({ label: `Hex 1d6: +${hexDmg} necrotic` });
  }
  if (weaponRiderDmg > 0 && weaponRider) {
    hitBonuses.push({
      label: `${weaponRider.spellId === 'divine_favor' ? 'Divine Favor' : 'Weapon rider'} ${weaponRider.dice}: +${weaponRiderDmg} ${weaponRider.damageType}`,
    });
  }
  if (smiteRiderDmg > 0 && pendingSmite?.dice) {
    hitBonuses.push({
      label:
        `Smite ${pendingSmite.dice}: +${smiteRiderDmg} ${pendingSmite.damageType ?? ''}`.trim(),
    });
  }
  if (rageBonus > 0) {
    hitBonuses.push({ label: `Rage: +${rageBonus}` });
  }
  if (brutalStrikeDmg > 0) {
    hitBonuses.push({
      label: `Brutal Strike ${brutalDice}${isCrit ? ' (crit, doubled)' : ''}: +${brutalStrikeDmg}`,
    });
  }
  if (overwhelmingStrikeDmg > 0) {
    hitBonuses.push({ label: `Overwhelming Strike (nat 20): +${overwhelmingStrikeDmg}` });
  }
  if (overcomeResist && (target.resistances ?? []).includes(effectiveDamageType ?? '')) {
    hitBonuses.push({ label: `Overcome Defenses: ignores ${effectiveDamageType} Resistance` });
  }
  if (dmgNote) {
    // dmgNote arrives as " [resistant: 6 → 3]" — strip leading space and
    // the surrounding brackets so the composer's fmt.note wrap doesn't
    // double-bracket.
    const labelText = dmgNote.replace(/^\s*\[(.*)\]\s*$/, '$1');
    hitBonuses.push({ label: labelText });
  }
  if (smiteDmg > 0) {
    const expr = isCrit ? `${smiteDice * 2}d8 (crit)` : `${smiteDice}d8`;
    hitBonuses.push({ label: `Divine Smite ${expr}: +${smiteDmg} radiant` });
  }
  if (improvedSmiteDmg > 0) {
    const expr = isCrit ? '2d8 (crit)' : '1d8';
    hitBonuses.push({ label: `Improved Divine Smite ${expr}: +${improvedSmiteDmg} radiant` });
  }
  if (divineStrikeDmg > 0) {
    hitBonuses.push({ label: `Divine Strike ${dsDie}: +${divineStrikeDmg} radiant` });
  }
  if (eldritchSmiteDmg > 0) {
    hitBonuses.push({
      label: `Eldritch Smite ${eldritchSmiteExpr}${isCrit ? ' (crit)' : ''}: +${eldritchSmiteDmg} force`,
    });
  }
  if (primalStrikeLabel) hitBonuses.push({ label: primalStrikeLabel });
  for (const label of itemRiderLabels) hitBonuses.push({ label });
  if (lifedrinkerDmg > 0) {
    hitBonuses.push({ label: `Lifedrinker 1d6: +${lifedrinkerDmg} necrotic` });
  }
  composeNow(ctx, {
    kind: 'attack_hit',
    attackerId: pc.char.id,
    attackerName: pc.char.name,
    target,
    weapon: weaponItem ?? null,
    damage: totalDmg,
    damageType: effectiveDamageType ?? 'physical',
    isCrit,
    toHit: atk.total,
    targetAc: target.ac,
    atkNote,
    bonuses: hitBonuses,
  });
  // Item on-hit aftermath: rider saves, slays, the Hammer's thunderclap, and
  // Sword of Life Stealing's Temporary Hit Points.
  if (itemHit.after.length) ctx.narrative += ` ${fmt.note(`[${itemHit.after.join('; ')}]`)}`;
  if (hammerThrow.thrown) ctx.narrative += thunderclap(ctx, weaponItem, targetId);
  if (itemHit.heal > 0) {
    const hp = Math.min(pc.char.max_hp, pc.char.hp + itemHit.heal);
    updatePcActor(ctx, { hp });
    ctx.st = {
      ...ctx.st,
      entities: (ctx.st.entities ?? []).map((e) =>
        e.id === pc.char.id && !e.isEnemy ? { ...e, hp } : e
      ),
    };
    ctx.narrative += ` ${fmt.note(`[${pc.char.name} drains ${itemHit.heal} Hit Points (now ${hp}/${pc.char.max_hp})]`)}`;
  }
  if (itemHit.tempHp > (pc.char.temp_hp ?? 0)) {
    updatePcActor(ctx, { temp_hp: itemHit.tempHp });
    ctx.narrative += ` ${fmt.note(`[${pc.char.name} gains ${itemHit.tempHp} Temporary Hit Points]`)}`;
  }

  // ── Ranger Superior Hunter's Prey (L11) ──────────────────────────────
  // Once per turn, when you deal Hunter's Mark damage to the marked target,
  // deal that same extra (Force) damage to a different creature within 30 ft.
  if (
    huntersMarkDmg > 0 &&
    pc.char.subclass === 'hunter' &&
    getClassLevel(pc.char, 'ranger') >= 11 &&
    !pc.char.turn_actions.superior_hunters_prey_used
  ) {
    const markEnt = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
    const shpTarget = markEnt
      ? (ctx.st.entities ?? []).find(
          (e) =>
            e.isEnemy &&
            e.hp > 0 &&
            e.id !== targetId &&
            Math.max(Math.abs(e.pos.x - markEnt.pos.x), Math.abs(e.pos.y - markEnt.pos.y)) <= 6
        )
      : undefined;
    if (shpTarget) {
      const shpEnemy = getEnemyById(ctx.seed, shpTarget.id);
      const { damage: shpDmg, note: shpNote } = applyDamageMultiplier(
        huntersMarkDmg,
        'force',
        shpEnemy ?? {}
      );
      const shpNewHp = Math.max(0, shpTarget.hp - shpDmg);
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === shpTarget.id ? { ...e, hp: shpNewHp } : e
        ),
      };
      updatePcActor(ctx, {
        turn_actions: { ...pc.char.turn_actions, superior_hunters_prey_used: true },
      });
      const shpName = shpEnemy?.name ?? shpTarget.id;
      ctx.narrative += ` ${fmt.note(`[Superior Hunter's Prey: ${shpName} also takes ${shpDmg} force${shpNote}${shpNewHp <= 0 ? ' (killed)' : ''}]`)}`;
      if (shpNewHp <= 0) {
        const shpSplit = splitEncounterXp(ctx.st, pc.char.id, shpEnemy?.xp ?? 0);
        ctx.st = shpSplit.st;
        updatePcActor(ctx, { xp: (pc.char.xp || 0) + shpSplit.share });
        ctx.narrative += applyPartyLevelUps(ctx.st, pc.char, ctx.context);
      }
    }
  }

  // ── Barbarian Brutal Strike effect application (on a hit) ────────────
  if (brutalStrikeApplies && atk.hit && newEnemyHp > 0) {
    const bsCharEnt = ctx.st.entities?.find((e) => e.id === pc.char.id);
    const bsTargetEnt = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
    if (brutalRiders.includes('forceful') && bsCharEnt && bsTargetEnt) {
      // Push 15 ft (3 squares) straight away from the attacker...
      const dx = Math.sign(bsTargetEnt.pos.x - bsCharEnt.pos.x);
      const dy = Math.sign(bsTargetEnt.pos.y - bsCharEnt.pos.y);
      const pushedPos = { x: bsTargetEnt.pos.x + dx * 3, y: bsTargetEnt.pos.y + dy * 3 };
      // ...then move up to half Speed straight toward the target (no OA),
      // stopping adjacent. Direct entity move ⇒ no opportunity attacks.
      const halfSpeedSquares = Math.floor(
        effectiveSpeed(pc.char, ctx.context.lootTable) / 2 / SQUARE_SIZE
      );
      const distToPushed = Math.max(
        Math.abs(pushedPos.x - bsCharEnt.pos.x),
        Math.abs(pushedPos.y - bsCharEnt.pos.y)
      );
      const followSquares = Math.min(halfSpeedSquares, Math.max(0, distToPushed - 1));
      const followedPos = {
        x: bsCharEnt.pos.x + dx * followSquares,
        y: bsCharEnt.pos.y + dy * followSquares,
      };
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? { ...e, pos: pushedPos }
            : e.id === pc.char.id
              ? { ...e, pos: followedPos }
              : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Forceful Blow: ${target.name} pushed 15 ft; ${pc.char.name} closes ${followSquares * SQUARE_SIZE} ft]`)}`;
    }
    if (brutalRiders.includes('hamstring') && bsTargetEnt) {
      // -15 ft Speed until the start of your next turn — honored by
      // attemptEnemyApproach; cleared on round wrap.
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? { ...e, conditions: [...e.conditions.filter((c) => c !== 'hamstrung'), 'hamstrung'] }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Hamstring Blow: ${target.name}'s Speed −15 ft]`)}`;
    }
    // SRD Improved Brutal Strike (L13) — Staggering Blow: Disadvantage on the
    // target's next saving throw, and no Opportunity Attacks until the start of
    // your next turn. Simplification: one `staggered` tag covers both and
    // lasts until the round wraps — every save it makes in that window has
    // Disadvantage (registry `disadvantageSaves`), and `opportunityAttackTriggers`
    // skips it.
    if (brutalRiders.includes('staggering') && bsTargetEnt) {
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== 'staggered'), 'staggered'],
              }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Staggering Blow: ${target.name} has Disadvantage on its next save and can't make Opportunity Attacks]`)}`;
    }
    // SRD Improved Brutal Strike (L13) — Sundering Blow: the next attack roll
    // another creature makes against the target before your next turn gains
    // +5. Tagged with the Barbarian's id (their own attacks don't consume it);
    // `computeAttackEdges` spends it, and the round wrap clears it.
    if (brutalRiders.includes('sundering') && bsTargetEnt) {
      const tag = sunderedTag(pc.char.id);
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? { ...e, conditions: [...e.conditions.filter((c) => c !== tag), tag] }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Sundering Blow: the next attack against ${target.name} by an ally gains +5]`)}`;
    }
  }

  // ── SRD smite secondary effect (Shining / Ensnaring Strike) ──────────
  // The armed strike is spent on this hit regardless of the target's fate; the
  // on-hit effect lands only if the target survives. Both effects expire via the
  // timed-condition hook (1-minute cap) — Ensnaring also via its STR save-ends.
  if (smiteHits && pendingSmite) {
    pc.char.pending_smite = undefined;
    if (newEnemyHp > 0 && pendingSmite.appliesFaerieFire) {
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== 'faerie_fired'), 'faerie_fired'],
                condition_durations: { ...e.condition_durations, faerie_fired: 10 },
              }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[${target.name} is wreathed in light — attacks against it have Advantage]`)}`;
    }
    if (newEnemyHp > 0 && pendingSmite.appliesCondition && pendingSmite.conditionSave) {
      const cond = pendingSmite.appliesCondition;
      const saveAbility = pendingSmite.conditionSave;
      const smiteDc = 8 + profBonus(pc.char) + abilityMod(pc.char.cha);
      const targetStat = ((target as unknown as Record<string, number>)[saveAbility] ??
        10) as number;
      // SRD Magic Resistance (smite spells: Advantage) + Legendary Resistance.
      const smiteSave = enemySaveD20(target, true, () => rollDice('1d20')) + abilityMod(targetStat);
      const smiteLegendary = legendaryResist(
        ctx.st,
        { ...target, id: targetId },
        smiteSave < smiteDc
      );
      ctx.narrative += smiteLegendary.note;
      const saved = !smiteLegendary.failed;
      if (saved) {
        ctx.narrative += ` ${fmt.note(`[${target.name} resists — ${saveAbility.toUpperCase()} save vs ${cond}]`)}`;
      } else if (!target.condition_immunities?.includes(cond)) {
        ctx.st = {
          ...ctx.st,
          entities: (ctx.st.entities ?? []).map((e) =>
            e.id === targetId && e.isEnemy
              ? {
                  ...e,
                  conditions: [...e.conditions.filter((c) => c !== cond), cond],
                  condition_durations: { ...e.condition_durations, [cond]: 10 },
                  save_ends: { ...e.save_ends, [cond]: { ability: saveAbility, dc: smiteDc } },
                  save_ends_acted: (e.save_ends_acted ?? []).filter((c) => c !== cond),
                }
              : e
          ),
        };
        ctx.narrative += ` ${fmt.note(`[${target.name} is ${cond}! (${saveAbility.toUpperCase()} save ends)]`)}`;
      }
    }
  }

  // ── SRD Cunning Strike effect application ───────────────────────
  if (pc.char.turn_actions.cunning_strike_pending && sneakDmg > 0 && newEnemyHp > 0) {
    const csEffect = pc.char.turn_actions.cunning_strike_pending;
    const csDc = 8 + profBonus(pc.char) + abilityMod(pc.char.dex);
    updatePcActor(ctx, {
      turn_actions: { ...pc.char.turn_actions, cunning_strike_pending: undefined },
    });
    if (csEffect === 'trip') {
      const enemyDex = (target.dex ?? 10) as number;
      const dexSave = rollDice('1d20') + abilityMod(enemyDex);
      // SRD Legendary Resistance.
      const tripLegendary = legendaryResist(ctx.st, { ...target, id: targetId }, dexSave < csDc);
      ctx.narrative += tripLegendary.note;
      if (tripLegendary.failed) {
        ctx.st = {
          ...ctx.st,
          entities: (ctx.st.entities ?? []).map((e) =>
            e.id === targetId && e.isEnemy
              ? {
                  ...e,
                  conditions: [...e.conditions.filter((c) => c !== 'prone'), 'prone'],
                }
              : e
          ),
        };
        composeNow(ctx, {
          kind: 'condition_applied',
          targetId,
          targetName: target.name,
          condition: 'prone',
          source: 'Cunning Strike: Trip',
          prose: ` ${fmt.note(`[Cunning Strike — Trip: DEX ${dexSave} vs DC ${csDc} — ${target.name} is prone!]`)}`,
        });
      } else {
        ctx.narrative += ` ${fmt.note(`[Cunning Strike — Trip: DEX ${dexSave} vs DC ${csDc} — resists]`)}`;
      }
    } else if (csEffect === 'poison') {
      const enemyCon = (target.con ?? 10) as number;
      const conSave = rollDice('1d20') + abilityMod(enemyCon);
      if (target.condition_immunities?.includes('poisoned')) {
        ctx.narrative += ` ${fmt.note(`[Cunning Strike — Poison: ${target.name} is immune]`)}`;
      } else if (
        // SRD Legendary Resistance.
        legendaryResistInto(ctx, { ...target, id: targetId }, conSave < csDc)
      ) {
        ctx.st = {
          ...ctx.st,
          entities: (ctx.st.entities ?? []).map((e) =>
            e.id === targetId && e.isEnemy
              ? {
                  ...e,
                  conditions: [...e.conditions.filter((c) => c !== 'poisoned'), 'poisoned'],
                }
              : e
          ),
        };
        composeNow(ctx, {
          kind: 'condition_applied',
          targetId,
          targetName: target.name,
          condition: 'poisoned',
          source: 'Cunning Strike: Poison',
          prose: ` ${fmt.note(`[Cunning Strike — Poison: CON ${conSave} vs DC ${csDc} — ${target.name} is poisoned!]`)}`,
        });
      } else {
        ctx.narrative += ` ${fmt.note(`[Cunning Strike — Poison: CON ${conSave} vs DC ${csDc} — resists]`)}`;
      }
    } else if (csEffect === 'withdraw') {
      updatePcActor(ctx, {
        turn_actions: { ...pc.char.turn_actions, disengaged: true },
      });
      ctx.narrative += ` ${fmt.note(`[Cunning Strike — Withdraw: ${pc.char.name} disengages without provoking OAs]`)}`;
    } else if (csEffect === 'disarm') {
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== 'disarmed'), 'disarmed'],
              }
            : e
        ),
      };
      composeNow(ctx, {
        kind: 'condition_applied',
        targetId,
        targetName: target.name,
        condition: 'disarmed',
        source: 'Cunning Strike: Disarm',
        prose: ` ${fmt.note(`[Cunning Strike — Disarm: ${target.name} drops their weapon!]`)}`,
      });
    } else if (csEffect === 'daze' || csEffect === 'knock_out') {
      // SRD Devious Strikes (L14) — Daze (CON save or dazed) / Knock Out (CON
      // save or unconscious 1 min).
      const enemyCon = (target.con ?? 10) as number;
      const conSave = rollDice('1d20') + abilityMod(enemyCon);
      const applied = csEffect === 'daze' ? 'dazed' : 'unconscious';
      const label = csEffect === 'daze' ? 'Daze' : 'Knock Out';
      // SRD Legendary Resistance.
      if (legendaryResistInto(ctx, { ...target, id: targetId }, conSave < csDc)) {
        ctx.st = {
          ...ctx.st,
          entities: (ctx.st.entities ?? []).map((e) =>
            e.id === targetId && e.isEnemy
              ? {
                  ...e,
                  conditions: [...e.conditions.filter((c) => c !== applied), applied],
                  // SRD Daze — "on its next turn"; stamp a one-round duration so
                  // the round-wrap enemy tick expires it (same model as Obscure's
                  // Blinded) and the approach loop reads it while live. Knock Out
                  // (Unconscious) runs on its own end-of-turn save, so no finite
                  // duration here.
                  ...(applied === 'dazed'
                    ? { condition_durations: { ...e.condition_durations, dazed: 1 } }
                    : {}),
                }
              : e
          ),
        };
        composeNow(ctx, {
          kind: 'condition_applied',
          targetId,
          targetName: target.name,
          condition: applied,
          source: `Cunning Strike: ${label}`,
          prose: ` ${fmt.note(`[Cunning Strike — ${label}: CON ${conSave} vs DC ${csDc} — ${target.name} is ${applied}!]`)}`,
        });
      } else {
        ctx.narrative += ` ${fmt.note(`[Cunning Strike — ${label}: CON ${conSave} vs DC ${csDc} — resists]`)}`;
      }
    } else if (csEffect === 'obscure') {
      // SRD Devious Strikes (L14) — Obscure: the target is Blinded until the
      // end of its next turn (no save).
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== 'blinded'), 'blinded'],
                // Blinded until the end of its next turn ≈ one round; the
                // round-wrap enemy tick expires it.
                condition_durations: { ...e.condition_durations, blinded: 1 },
              }
            : e
        ),
      };
      composeNow(ctx, {
        kind: 'condition_applied',
        targetId,
        targetName: target.name,
        condition: 'blinded',
        source: 'Cunning Strike: Obscure',
        prose: ` ${fmt.note(`[Cunning Strike — Obscure: ${target.name} is blinded!]`)}`,
      });
    } else if (csEffect === 'stealth_attack') {
      // SRD Supreme Sneak (Thief L9) — Stealth Attack: keep your Hide
      // (Invisible) after the strike. (pansori doesn't drop Invisible on an
      // attack, so this reaffirms it.)
      updatePcActor(ctx, {
        conditions: pc.char.conditions.includes('invisible')
          ? pc.char.conditions
          : [...pc.char.conditions, 'invisible'],
      });
      ctx.narrative += ` ${fmt.note(`[Cunning Strike — Stealth Attack: ${pc.char.name} stays hidden]`)}`;
    }
  }

  // ── SRD Weapon Mastery on hit ────────────────────────────────────
  if (
    weaponItem?.mastery &&
    newEnemyHp > 0 &&
    (pc.char.weapon_masteries ?? []).includes(weaponItem.id)
  ) {
    // SRD Fighter L9 Tactical Master — pre-armed swap wins over the
    // weapon's printed mastery for this one attack.
    let mastery = weaponItem.mastery;
    if (pc.char.turn_actions.tactical_master_mastery) {
      mastery = pc.char.turn_actions.tactical_master_mastery;
      updatePcActor(ctx, {
        turn_actions: { ...pc.char.turn_actions, tactical_master_mastery: undefined },
      });
      ctx.narrative += ` ${fmt.note(`[Tactical Master: applying ${mastery.toUpperCase()}]`)}`;
    }
    const weaponDc = 8 + profBonus(pc.char) + abilityMod(pc.char.str);
    if (mastery === 'vex') {
      const tag = `vexed_by_${pc.char.id}`;
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? { ...e, conditions: [...e.conditions.filter((c) => c !== tag), tag] }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Vex: advantage on your next attack vs ${target.name}]`)}`;
    } else if (mastery === 'topple') {
      const enemyCon = (target.con ?? 10) as number;
      const conSave = rollDice('1d20') + abilityMod(enemyCon);
      // SRD Legendary Resistance.
      if (legendaryResistInto(ctx, { ...target, id: targetId }, conSave < weaponDc)) {
        ctx.st = {
          ...ctx.st,
          entities: (ctx.st.entities ?? []).map((e) =>
            e.id === targetId && e.isEnemy
              ? {
                  ...e,
                  conditions: [...e.conditions.filter((c) => c !== 'prone'), 'prone'],
                }
              : e
          ),
        };
        composeNow(ctx, {
          kind: 'condition_applied',
          targetId,
          targetName: target.name,
          condition: 'prone',
          source: 'Topple (weapon mastery)',
          prose: ` ${fmt.note(`[Topple: CON ${conSave} vs DC ${weaponDc} — ${target.name} is prone!]`)}`,
        });
      } else {
        ctx.narrative += ` ${fmt.note(`[Topple: CON ${conSave} vs DC ${weaponDc} — resists]`)}`;
      }
    } else if (mastery === 'push') {
      // SRD Push — up to 10 ft straight away, only if Large or smaller. The
      // push stops at walls, creatures and the grid edge.
      const charEnt = ctx.st.entities?.find((e) => e.id === pc.char.id);
      const targetEnt = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
      if (charEnt && targetEnt && sizeRank(target.size) > sizeRank('large')) {
        ctx.narrative += ` ${fmt.note(`[Push: ${target.name} is too big to push]`)}`;
      } else if (charEnt && targetEnt) {
        const pushed = pushEntityAway(
          ctx.st,
          targetId,
          charEnt.pos,
          10,
          ctx.context,
          ctx.seed,
          ctx.st.current_room,
          ctx.roomObstacleCells
        );
        ctx.st = pushed.st;
        ctx.narrative +=
          pushed.pushedFt > 0
            ? ` ${fmt.note(`[Push: ${target.name} shoved ${pushed.pushedFt} ft back]`)}`
            : ` ${fmt.note(`[Push: no room to push ${target.name} back]`)}`;
      }
    } else if (mastery === 'sap') {
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== 'sapped'), 'sapped'],
              }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Sap: ${target.name} has disadvantage on its next attack]`)}`;
    } else if (mastery === 'slow') {
      // SRD Slow weapon mastery — narrative-only "speed -10 ft"
      // marker. Distinct from the Slow SPELL's `slowed` condition
      // (speed halved, -2 AC, -2 Dex saves). Renamed from `slowed`
      // to `slow_struck` to avoid name collision with the spell;
      // neither path reads the condition for engine effects today.
      ctx.st = {
        ...ctx.st,
        entities: (ctx.st.entities ?? []).map((e) =>
          e.id === targetId && e.isEnemy
            ? {
                ...e,
                conditions: [...e.conditions.filter((c) => c !== 'slow_struck'), 'slow_struck'],
              }
            : e
        ),
      };
      ctx.narrative += ` ${fmt.note(`[Slow: ${target.name}'s speed -10 ft]`)}`;
    } else if (mastery === 'cleave') {
      // SRD Cleave (greataxe, halberd) — make a SEPARATE melee attack roll
      // against a second creature within 5 ft of the first AND within your
      // reach; on a HIT it takes the weapon's damage die (no ability mod, unless
      // negative). (Crit doubling on the cleave swing is not modeled.)
      const targetEnt = ctx.st.entities?.find((e) => e.id === targetId && e.isEnemy);
      const attackerEnt = ctx.st.entities?.find((e) => e.id === pc.char.id && !e.isEnemy);
      const reachCells = weaponItem.reach ? 2 : 1;
      if (targetEnt && attackerEnt && weaponItem.damage) {
        const cleaveTarget = (ctx.st.entities ?? []).find(
          (e) =>
            e.isEnemy &&
            e.hp > 0 &&
            e.id !== targetId &&
            // within 5 ft of the first target …
            Math.max(Math.abs(e.pos.x - targetEnt.pos.x), Math.abs(e.pos.y - targetEnt.pos.y)) <=
              1 &&
            // … and within the attacker's reach.
            Math.max(
              Math.abs(e.pos.x - attackerEnt.pos.x),
              Math.abs(e.pos.y - attackerEnt.pos.y)
            ) <= reachCells
        );
        if (cleaveTarget) {
          const cleaveEnemy = getEnemyById(ctx.seed, cleaveTarget.id);
          // The separate Cleave attack roll vs the second creature's AC, using
          // the same to-hit modifiers as the main swing.
          const cleaveAc = cleaveEnemy?.ac ?? 10;
          const cleaveD20 = rollDice('1d20');
          const cleaveTotal = cleaveD20 + atk.atkMod + atk.prof + totalAttackBonus;
          const cleaveName = cleaveEnemy?.name ?? cleaveTarget.id;
          const cleaveHit = cleaveD20 === 20 || (cleaveD20 !== 1 && cleaveTotal >= cleaveAc);
          if (!cleaveHit) {
            ctx.narrative += ` ${fmt.note(`[Cleave misses ${cleaveName}! (d20 ${cleaveD20}+${atk.atkMod + atk.prof + totalAttackBonus} = ${cleaveTotal} vs AC ${cleaveAc})]`)}`;
          } else {
            // SRD: the weapon's damage, no ability modifier (unless negative).
            const rawCleaveDmg = Math.max(1, rollDice(weaponItem.damage) + Math.min(0, atk.atkMod));
            // Apply enemy resistance / vulnerability to the cleave damage type.
            const { damage: cleaveDmg, note: cleaveDmgNote } = applyDamageMultiplier(
              rawCleaveDmg,
              weaponItem.damageType,
              cleaveEnemy ?? {}
            );
            const cleaveNewHp = Math.max(0, cleaveTarget.hp - cleaveDmg);
            ctx.st = {
              ...ctx.st,
              entities: (ctx.st.entities ?? []).map((e) =>
                e.id === cleaveTarget.id ? { ...e, hp: cleaveNewHp } : e
              ),
            };
            ctx.narrative += ` ${fmt.note(`[Cleave: ${cleaveName} also takes ${cleaveDmg} damage!${cleaveDmgNote}${cleaveNewHp <= 0 ? ' (killed)' : ''}]`)}`;
            if (cleaveNewHp <= 0) {
              const cleaveXp = getEnemyById(ctx.seed, cleaveTarget.id)?.xp ?? 0;
              const cleaveSplit = splitEncounterXp(ctx.st, pc.char.id, cleaveXp);
              ctx.st = cleaveSplit.st;
              updatePcActor(ctx, { xp: (pc.char.xp || 0) + cleaveSplit.share });
              ctx.narrative += applyPartyLevelUps(ctx.st, pc.char, ctx.context);
            }
          }
        }
      }
    }
  }

  if (newEnemyHp <= 0) {
    const xpGain = target.xp ?? 10 + (target.hp || 8);
    const killSplit = splitEncounterXp(ctx.st, pc.char.id, xpGain);
    ctx.st = killSplit.st;
    const xpShare = killSplit.share;
    updatePcActor(ctx, { xp: (pc.char.xp || 0) + xpShare });
    ctx.st = {
      ...ctx.st,
      entities: (ctx.st.entities ?? []).map((e) =>
        e.id === targetId && e.isEnemy ? { ...e, hp: 0 } : e
      ),
      enemies_killed: [...ctx.st.enemies_killed, targetId],
    };
    ctx.narrative += grantDarkOnesBlessing(pc.char);
    // Only end combat once every enemy in the room is down
    if (isRoomCleared(ctx.st, ctx.seed, ctx.roomId)) {
      ctx.st = endCombatState(ctx.st);
      updatePcActor(ctx, {
        conditions: pc.char.conditions.filter((c) => c !== 'raging'),
      });
    }
    const killProse =
      ' ' +
      fillEnemyTokens(pick(ctx.context.narratives.killShot), target).replace(
        '{xp}',
        String(xpShare)
      );
    composeNow(ctx, {
      kind: 'attack_kill',
      attackerId: pc.char.id,
      attackerName: pc.char.name,
      victimId: targetId,
      victimName: target.name,
      xp: xpShare,
      killProse,
    });
    grantEnemyDrops(ctx, target);
    ctx.narrative += applyPartyLevelUps(ctx.st, pc.char, ctx.context);
    ctx.usedInitiative = true;
    return true;
  }
  ctx.st = {
    ...ctx.st,
    entities: (ctx.st.entities ?? []).map((e) => {
      if (e.id !== targetId || !e.isEnemy) return e;
      const updated = {
        ...e,
        hp: newEnemyHp,
        temp_hp: newEnemyTempHp > 0 ? newEnemyTempHp : undefined,
      };
      // SRD Polymorph form-drop: when the polymorph buffer
      // (temp_hp) depletes to 0, the form ends. Clear polymorph_state
      // + the polymorphed condition; the entity's real `hp` is
      // unchanged (it was never modified by the polymorph cast).
      if (polymorphFormDrops) {
        return {
          ...updated,
          temp_hp: undefined,
          polymorph_state: undefined,
          conditions: e.conditions.filter((c) => c !== 'polymorphed'),
        };
      }
      return updated;
    }),
  };
  // SRD Eldritch Smite — the target, if Huge or smaller, is knocked Prone.
  if (eldritchSmiteDmg > 0 && sizeRank(target.size) <= sizeRank('huge')) {
    ctx.st = {
      ...ctx.st,
      entities: (ctx.st.entities ?? []).map((e) =>
        e.id === targetId && e.isEnemy && !e.conditions.includes('prone')
          ? { ...e, conditions: [...e.conditions, 'prone'] }
          : e
      ),
    };
    ctx.narrative += ` ${fmt.note(`[Eldritch Smite: ${target.name} is knocked prone]`)}`;
  }
  if (polymorphFormDrops) {
    const formName = enemyEnt?.polymorph_state?.formName ?? 'the beast form';
    ctx.narrative += ` The ${formName} form shatters — ${target.name} returns to themselves!`;
  }
  ctx.narrative += fortitudeNote;
  ctx.narrative += ` ${enemyRef(target, true)} has ${fmt.hp(newEnemyHp)} HP remaining. `;
  // SRD Dominate — taking damage lets the target re-save to break free.
  dominatedDamageReSave(ctx, targetId, target.name);
  return false;
}

/**
 * Re-export so the attack handler can pull both the helper and the
 * extra-attack count from one location without a separate import.
 */
export { extraAttackCountForChar };
