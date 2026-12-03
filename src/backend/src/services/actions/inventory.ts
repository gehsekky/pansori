import {
  abilityMod,
  profBonus,
  resolveMysteryConsumable,
  resolveSaveWithAdvantage,
  rollConditionSave,
  rollDice,
} from '../rulesEngine.js';
import { applyOilOfSharpness, expendedSlotLevel, potionRounds, resolvePotion } from '../potions.js';
import {
  attuneBlocker,
  chargesLeft,
  dailyUsed,
  markDaily,
  maxCastableLevel,
  orbBond,
  restsLeft,
  spendCharges,
} from '../chargedItems.js';
import { commitCharacter, getItemData, hasSaveProficiency } from '../gameEngine.js';
import { hasSkillProficiency, maxAttunement } from '../multiclass.js';
import type { ActionHandler } from './types.js';
import { applyDamage } from '../damage.js';
import { characterAc } from '../armorClass.js';
import { clearInstance } from '../equipment.js';
import { fmt } from '../narrativeFmt.js';
import { syncSetAbilities } from '../wornEffects.js';
import { updatePcActor } from './actor.js';

/**
 * `attune`: SRD — bind to a magic item that requires
 * attunement. Out-of-combat only. Cap of 3 attuned items per
 * character (SRD rule). De-attunement is implicit on item transfer
 * elsewhere.
 */
export const handleAttune: ActionHandler<{ type: 'attune'; instanceId: string }> = (
  ctx,
  action
) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only PCs can attune to items.' };
  const { char } = ctx.actor;
  if (ctx.st.combat_active) {
    ctx.narrative = 'You cannot attune to items during combat.';
    return;
  }
  const instanceId = action.instanceId;
  const invItem = char.inventory.find((i) => i.instance_id === instanceId);
  if (!invItem) {
    ctx.narrative = "You don't have that item.";
    return;
  }
  const lootItem = ctx.context.lootTable.find((l) => l.id === invItem.id);
  if (!lootItem?.requiresAttunement) {
    ctx.narrative = `The ${invItem.name} doesn't require attunement.`;
    return;
  }
  const attunedList = char.attuned_items ?? [];
  if (attunedList.includes(instanceId)) {
    ctx.narrative = `You are already attuned to the ${invItem.name}.`;
    return;
  }
  // SRD "Requires Attunement by a Spellcaster" / by a named class.
  const blocker = attuneBlocker(char, lootItem);
  if (blocker) {
    ctx.narrative = blocker;
    return;
  }
  // SRD Thief Use Magic Device (L13) raises the cap to 4; otherwise 3.
  const attuneCap = maxAttunement(char);
  if (attunedList.length >= attuneCap) {
    ctx.narrative = `You can only be attuned to ${attuneCap} items at a time. De-attune one first.`;
    return;
  }
  // Attunement can switch on held effects (Hammer of Thunderbolts' Might of
  // Giants raising a worn Belt's Strength) — re-derive them now.
  const attunedChar = { ...char, attuned_items: [...attunedList, instanceId] };
  syncSetAbilities(attunedChar, ctx.context.lootTable);
  attunedChar.ac = characterAc(attunedChar, ctx.context.lootTable);
  updatePcActor(ctx, attunedChar);
  let narrative = `You spend a moment focusing on the ${invItem.name}, attuning yourself to its magic. (${attunedList.length + 1}/${attuneCap} attuned items)`;
  // Cursed items reveal on attunement (SRD). The curse text is
  // appended so the player learns about the curse and knows they're
  // bound until remove-curse or equivalent.
  if (lootItem.cursed) {
    narrative += ` ⚠ Curse revealed: ${lootItem.curseDesc ?? 'this item is cursed. You cannot end the attunement by choice.'}`;
  }
  ctx.narrative = narrative;
};

/**
 * `de_attune`: voluntarily end attunement with a magic item (SRD
 * — "If you cease attunement, you spend another short rest..."
 * — Pansori treats this as out-of-combat, no resource cost). Cursed
 * items resist voluntary de-attunement — only the Remove Curse spell
 * breaks that bond (see castSpell/buff.ts).
 */
export const handleDeAttune: ActionHandler<{ type: 'de_attune'; instanceId: string }> = (
  ctx,
  action
) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only PCs can end attunement.' };
  const { char } = ctx.actor;
  if (ctx.st.combat_active) {
    ctx.narrative = 'You cannot end attunement during combat.';
    return;
  }
  const attunedList = char.attuned_items ?? [];
  if (!attunedList.includes(action.instanceId)) {
    ctx.narrative = 'You are not attuned to that item.';
    return;
  }
  const invItem = char.inventory.find((i) => i.instance_id === action.instanceId);
  const lootItem = invItem ? ctx.context.lootTable.find((l) => l.id === invItem.id) : undefined;
  if (lootItem?.cursed) {
    ctx.narrative = `The curse on the ${invItem?.name ?? 'item'} prevents voluntary de-attunement. Only the Remove Curse spell can break this bond.`;
    return;
  }
  // SRD Dragon Orb — Charmed by the orb, you can't end your attunement to it.
  if (invItem && orbBond(char, invItem) === 'charmed') {
    ctx.narrative = `The ${invItem.name} won't let you go — the dragon within holds you in its thrall.`;
    return;
  }
  // De-attuning a currently-equipped attunement-required item also
  // implicitly unequips it (since the equip check gates on attunement).
  let next = {
    ...char,
    attuned_items: attunedList.filter((id) => id !== action.instanceId),
    // SRD Dragon Orb — control lasts only while attuned.
    inventory: char.inventory.map((i) =>
      i.instance_id === action.instanceId && i.orb_bond ? { ...i, orb_bond: undefined } : i
    ),
  };
  if (lootItem?.requiresAttunement) {
    next = { ...next, equipment: clearInstance(next.equipment, action.instanceId) };
  }
  // Ending attunement drops the item's worn effects. A `set_ability` item
  // (Amulet of Health, Belt of Giant Strength, …) must restore the true base
  // score (and unwind any CON-linked HP) — re-derive before the AC recompute,
  // which reads the live dex.
  syncSetAbilities(next, ctx.context.lootTable);
  // If it carried an AC bonus (Cloak / Ring of Protection), recompute the stored
  // AC so it falls off now rather than waiting for the next combat-start / rest.
  next = {
    ...next,
    ac: characterAc(next, ctx.context.lootTable),
  };
  updatePcActor(ctx, next);
  ctx.narrative = `You release your attunement to the ${invItem?.name ?? 'item'}.`;
};

/**
 * `use`: invoke a held item. Weapon/armor items get a "use 'equip'
 * instead" hint. Consumables branch by effect:
 * - heal: rollDice + medicine-skill prof bonus, can target self or
 *   another party member; syncs grid entity HP
 * - con_advantage: CON save with advantage, consumes the item
 * - mystery: random heal / hurt / nothing
 *
 * In combat: potion-like consumables cost a bonus action (SRD 5.2.1
 *); everything else costs a full action.
 */
export const handleUse: ActionHandler<{
  type: 'use';
  itemId: string;
  targetCharId?: string;
}> = (ctx, action) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only PCs can use items.' };
  const { char, safeIdx } = ctx.actor;
  const held = char.inventory?.find((i) => i.id === action.itemId);
  if (!held) {
    ctx.narrative = "You search your pack — you don't have that.";
    return;
  }
  const itemData = getItemData(held, ctx.context);
  const firstIdx = char.inventory.findIndex((i) => i.id === held.id);

  let nextChar = char;
  let nextSt = ctx.st;
  let narrative: string;

  if (itemData.activate) {
    // SRD activated wondrous items — a Magic action while worn (and attuned),
    // spending a charge or the once-per-dawn use.
    const act = itemData.activate;
    const inst = held.instance_id;
    // A `carried` item (Pearl of Power) works from the pack.
    const worn = !!itemData.carried || Object.values(nextChar.equipment ?? {}).includes(inst);
    const attunedOk = !itemData.requiresAttunement || (nextChar.attuned_items ?? []).includes(inst);
    if (!worn || !attunedOk) {
      ctx.narrative = `You must be wearing${itemData.requiresAttunement ? ' and attuned to' : ''} the ${held.name} to use it.`;
      return;
    }
    if (act.effect.kind === 'regain_slot' && !expendedSlotLevel(nextChar, act.effect.maxLevel)) {
      ctx.narrative = `You have no expended spell slot of level ${act.effect.maxLevel} or lower to restore.`;
      return;
    }
    const econ = act.bonusAction ? 'bonus_action_used' : 'action_used';
    if (nextSt.combat_active && nextChar.turn_actions[econ]) {
      ctx.narrative = `You have already used your ${act.bonusAction ? 'Bonus Action' : 'action'} this turn.`;
      return;
    }
    if ((act.daily || act.rechargeDays) && dailyUsed(held, 'activate')) {
      const n = restsLeft(held, 'activate');
      ctx.narrative = act.rechargeDays
        ? `The ${held.name} is still recovering — ${n} more Long Rest${n === 1 ? '' : 's'}.`
        : `The ${held.name} can't do that again until dawn.`;
      return;
    }
    // SRD Rod of Absorption — stored energy becomes an expended spell slot.
    if (act.effect.kind === 'energy_slot') {
      const energy = held.energy ?? itemData.absorbSpells?.startEnergy ?? 0;
      const cap = Math.min(act.effect.maxLevel, energy, maxCastableLevel(nextChar));
      const lvl = cap > 0 ? expendedSlotLevel(nextChar, cap) : 0;
      if (!lvl) {
        ctx.narrative = `The ${held.name} holds ${energy} level${energy === 1 ? '' : 's'} of spell energy — there's no expended slot it can refill.`;
        return;
      }
      const usedSlots = nextChar.spell_slots_used ?? {};
      nextChar = {
        ...nextChar,
        spell_slots_used: { ...usedSlots, [lvl]: Math.max(0, (usedSlots[lvl] ?? 0) - 1) },
        inventory: nextChar.inventory.map((i) =>
          i.instance_id === inst ? { ...i, energy: energy - lvl } : i
        ),
      };
      narrative = `${nextChar.name} draws ${lvl} level${lvl === 1 ? '' : 's'} of stored energy from the ${held.name} — a level ${lvl} spell slot is restored (${energy - lvl} left).`;
      updatePcActor(ctx, nextChar);
      ctx.st = nextSt;
      ctx.narrative = narrative;
      return;
    }
    if (act.charges && chargesLeft(held, itemData) < act.charges) {
      ctx.narrative = `The ${held.name} has no charges left.`;
      return;
    }
    // Roll a timed effect's duration once — every subject shares it.
    const effect =
      act.effect.kind === 'condition'
        ? { ...act.effect, rounds: potionRounds(act.effect.rounds) }
        : act.effect;
    // SRD Ring of X-ray Vision — using it again before a Long Rest risks
    // Exhaustion (a Constitution save).
    let reuseNote = '';
    if (act.reuseExhaustionDc && dailyUsed(held, 'activate')) {
      const failed = rollConditionSave(
        'con',
        nextChar.con,
        act.reuseExhaustionDc,
        hasSaveProficiency(nextChar, 'con', ctx.context),
        nextChar,
        0,
        nextChar.conditions
      );
      if (failed) {
        const lvl = Math.min(6, (nextChar.exhaustion_level ?? 0) + 1);
        nextChar = { ...nextChar, exhaustion_level: lvl };
        reuseNote = ` The strain tells — ${nextChar.name} fails a DC ${act.reuseExhaustionDc} Constitution save and gains a level of Exhaustion (now ${lvl}).`;
      } else {
        reuseNote = ` ${nextChar.name} shrugs off the strain (DC ${act.reuseExhaustionDc} Constitution save).`;
      }
    }
    const res = resolvePotion(effect, nextChar, nextSt, ctx.context);
    nextSt = res.st;
    nextChar = { ...res.target };
    if (act.daily || act.reuseExhaustionDc || act.rechargeDays) {
      markDaily(nextChar, inst, 'activate', act.rechargeDays);
    }
    // SRD Dust of Disappearance — party members within range share the effect.
    let partyNote = '';
    if (effect.kind === 'condition' && effect.party) {
      const range = effect.party;
      const me = nextSt.entities?.find((e) => e.id === nextChar.id);
      const near = (id: string) => {
        if (!nextSt.combat_active || !me) return true;
        const e = nextSt.entities?.find((x) => x.id === id);
        return (
          !!e && Math.max(Math.abs(e.pos.x - me.pos.x), Math.abs(e.pos.y - me.pos.y)) * 5 <= range
        );
      };
      const joined: string[] = [];
      nextSt = {
        ...nextSt,
        characters: nextSt.characters.map((c) => {
          if (c.id === nextChar.id || c.dead || c.hp <= 0 || !near(c.id)) return c;
          joined.push(c.name);
          return resolvePotion(effect, c, nextSt, ctx.context).target;
        }),
      };
      if (joined.length)
        partyNote = ` ${joined.join(', ')} ${joined.length > 1 ? 'share' : 'shares'} it.`;
    }
    const chargeNote = act.charges
      ? spendCharges(nextChar, inst, act.charges, ctx.context.lootTable)
      : '';
    narrative = `${nextChar.name} uses the ${held.name} — ${act.label}: ${nextChar.name} ${res.note}.${partyNote}${reuseNote}${chargeNote}`;
  } else if (itemData.studyIncrease) {
    // SRD Manuals and Tomes — 48 hours of study raise a score by 2 (max 30);
    // the book then loses its magic. Simplification: done out of combat, no
    // in-world time passes, and the spent book is removed.
    if (nextSt.combat_active) {
      ctx.narrative = `Studying the ${held.name} takes days — not mid-fight.`;
      return;
    }
    const ab = itemData.studyIncrease;
    const base = nextChar.ability_set_base?.[ab] ?? nextChar[ab];
    if (base >= 30) {
      ctx.narrative = `Your ${ab.toUpperCase()} can't rise any higher.`;
      return;
    }
    const raised = Math.min(30, base + 2);
    const modBefore = abilityMod(nextChar.con);
    nextChar = {
      ...nextChar,
      inventory: nextChar.inventory.filter((_, i) => i !== firstIdx),
      ...(nextChar.ability_set_base?.[ab] !== undefined
        ? { ability_set_base: { ...nextChar.ability_set_base, [ab]: raised } }
        : { [ab]: raised }),
    };
    // syncSetAbilities adjusts HP for a CON change from here; the direct bump
    // above needs its share added by hand.
    const modBumped = abilityMod(nextChar.con);
    syncSetAbilities(nextChar, ctx.context.lootTable);
    const extra = (modBumped - modBefore) * nextChar.level;
    if (extra) {
      nextChar.max_hp += extra;
      nextChar.hp = Math.min(nextChar.max_hp, nextChar.hp + extra);
    }
    nextChar.ac = characterAc(nextChar, ctx.context.lootTable);
    narrative = `${nextChar.name} spends long days with the ${held.name}. Their ${ab.toUpperCase()} rises to ${raised}, and the book's magic fades.`;
  } else if (itemData.slot === 'weapon') {
    narrative = `The ${held.name} is ready. Use "attack" to strike, or "equip" to make it your active weapon.`;
  } else if (itemData.slot === 'armor') {
    narrative = `The ${held.name} offers protection. Use "equip" to don it for a +${itemData.ac_bonus || 0} AC bonus.`;
  } else if (itemData.type === 'consumable' && itemData.potion) {
    // SRD Potions — drink it or administer it to an ally (a Bonus Action in
    // combat). Oils take minutes to apply, so not mid-fight.
    const potion = itemData.potion;
    const isOil = itemData.id.startsWith('oil_');
    const targetIdx = action.targetCharId
      ? nextSt.characters.findIndex((c) => c.id === action.targetCharId)
      : safeIdx;
    const isSelf = targetIdx < 0 || targetIdx === safeIdx;
    const consume = (c: typeof nextChar) => ({
      ...c,
      inventory: c.inventory.filter((_, i) => i !== firstIdx),
    });
    if (isOil && nextSt.combat_active) {
      ctx.narrative = `Applying the ${held.name} takes minutes — not something to do mid-fight.`;
      return;
    }
    if (potion.kind === 'sharpness') {
      const oiled = applyOilOfSharpness(nextChar, ctx.context.lootTable);
      if (!oiled) {
        ctx.narrative = `The ${held.name} needs a nonmagical slashing or piercing melee weapon in hand, or piercing ammunition, to coat.`;
        return;
      }
      nextChar = consume(oiled.char);
      narrative = oiled.note;
    } else {
      const drinker = isSelf ? nextChar : nextSt.characters[targetIdx];
      const res = resolvePotion(potion, drinker, nextSt, ctx.context);
      nextSt = res.st;
      const verb = isOil ? 'applies' : 'drinks';
      if (isSelf) {
        nextChar = consume(res.target);
        narrative = `${nextChar.name} ${verb} the ${held.name} and ${res.note}.`;
      } else {
        nextSt = commitCharacter(nextSt, res.target);
        nextChar = consume(nextChar);
        narrative = `${nextChar.name} gives ${res.target.name} the ${held.name}; ${res.target.name} ${res.note}.`;
      }
    }
  } else if (itemData.type === 'consumable') {
    if (itemData.heal) {
      const hasMedicine = hasSkillProficiency(nextChar, 'medicine');
      const healBonus = hasMedicine ? profBonus(nextChar) : 0;
      const healed = rollDice(itemData.heal) + healBonus;
      const bonusNote = healBonus > 0 ? ` (+${healBonus} medicine)` : '';

      const targetId = action.targetCharId;
      const targetIdx = targetId ? nextSt.characters.findIndex((c) => c.id === targetId) : safeIdx;
      const isSelf = !targetId || targetIdx === safeIdx;

      if (!isSelf && targetIdx >= 0) {
        const target = nextSt.characters[targetIdx];
        const newHp = Math.min(target.max_hp, target.hp + healed);
        nextSt = commitCharacter(nextSt, { ...target, hp: newHp });
        nextChar = {
          ...nextChar,
          inventory: nextChar.inventory.filter((_, i) => i !== firstIdx),
        };
        narrative = `${nextChar.name} uses the ${held.name} on ${target.name} — ${fmt.hp(healed)} HP restored${bonusNote} (now ${fmt.hp(newHp, target.max_hp)}).`;
      } else {
        const newHp = Math.min(nextChar.max_hp, nextChar.hp + healed);
        nextChar = {
          ...nextChar,
          hp: newHp,
          inventory: nextChar.inventory.filter((_, i) => i !== firstIdx),
        };
        nextSt = {
          ...nextSt,
          entities: (nextSt.entities ?? []).map((e) =>
            e.id === nextChar.id && !e.isEnemy ? { ...e, hp: newHp } : e
          ),
        };
        narrative = `You use the ${held.name} and recover ${fmt.hp(healed)} HP${bonusNote} (now ${fmt.hp(newHp, nextChar.max_hp)}).`;
      }
    } else if (itemData.effect === 'con_advantage') {
      nextChar = { ...nextChar, inventory: nextChar.inventory.filter((_, i) => i !== firstIdx) };
      const { roll1, roll2, best } = resolveSaveWithAdvantage(nextChar.con);
      narrative = `You use the ${held.name}. CON save with advantage: rolled ${roll1} and ${roll2} — keeping the ${best}. You feel steadier.`;
    } else if (itemData.effect === 'stabilize') {
      // Healer's Kit (SRD) — stabilize a dying creature: it stops rolling death
      // saves (the death-save flow reads `stable`). Reusable, so the kit is not
      // consumed. Targets a downed ally (hp 0, alive, not already stable) or the
      // user if they're the one dying. Mirrors Spare the Dying's stabilize.
      const targetId = action.targetCharId;
      const targetIdx = targetId ? nextSt.characters.findIndex((c) => c.id === targetId) : safeIdx;
      const isSelfT = targetIdx < 0 || targetIdx === safeIdx;
      const tgt = isSelfT ? nextChar : nextSt.characters[targetIdx];
      if (tgt.hp > 0 || tgt.dead) {
        narrative = `${tgt.name} doesn't need stabilizing.`;
      } else if (tgt.stable) {
        narrative = `${tgt.name} is already stable.`;
      } else if (isSelfT) {
        nextChar = { ...nextChar, stable: true };
        narrative = `You bind your own wounds with the ${held.name} — stabilized, you stop rolling death saves.`;
      } else {
        nextSt = commitCharacter(nextSt, { ...tgt, stable: true });
        narrative = `${nextChar.name} works the ${held.name} over ${tgt.name} — bandaged and stabilized, ${tgt.name} stops rolling death saves.`;
      }
    } else if (itemData.effect === 'mystery') {
      nextChar = { ...nextChar, inventory: nextChar.inventory.filter((_, i) => i !== firstIdx) };
      const { result, value } = resolveMysteryConsumable();
      if (result === 'heal') {
        nextChar = { ...nextChar, hp: Math.min(nextChar.max_hp, nextChar.hp + value) };
        narrative = `You use the ${held.name}. It tastes of regret and eucalyptus — but you feel better? +${fmt.hp(value)} HP.`;
      } else if (result === 'hurt') {
        // Mystery consumable can't kill — cap the damage at hp-1 then route
        // through applyDamage so concentration is checked correctly.
        const safeDmg = Math.min(value, Math.max(0, nextChar.hp - 1));
        const dmgResult = applyDamage(nextChar, nextSt, safeDmg);
        nextChar = dmgResult.char;
        nextSt = dmgResult.st;
        narrative = `You use the ${held.name}. Immediate. Searing. Regret. -${fmt.hp(value)} HP.${dmgResult.concentrationNote}`;
      } else {
        narrative = `You use the ${held.name}. Nothing happens. You stand there feeling foolish.`;
      }
    } else {
      narrative = `You use the ${held.name}. Something may have happened.`;
    }
  } else {
    narrative = itemData.useNarrative || `You examine the ${held.name}. Might come in handy.`;
  }

  if (nextSt.combat_active) {
    const isPotionLike =
      (itemData.type === 'consumable' &&
        (itemData.heal != null ||
          itemData.potion != null ||
          itemData.effect === 'con_advantage' ||
          itemData.effect === 'mystery')) ||
      !!itemData.activate?.bonusAction;
    nextChar = {
      ...nextChar,
      turn_actions: {
        ...nextChar.turn_actions,
        ...(isPotionLike ? { bonus_action_used: true } : { action_used: true }),
      },
    };
  }
  updatePcActor(ctx, nextChar);
  ctx.st = nextSt;
  ctx.narrative = narrative;
};
