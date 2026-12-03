import type { Character, Context } from '../../types.js';
import {
  POTION_SOURCE,
  elapseCharPotionTime,
  elapsePotionTime,
  endGiantStrength,
  hitDieHealing,
} from '../potions.js';
import { canRestInRoom, pick } from '../gameEngine.js';
import {
  channelDivinityUsesMax,
  clericChannelDivinityUses,
  getClassLevel,
  hasClass,
  wildShapeUsesMax,
} from '../multiclass.js';
import { rageUsesMax, spellSlotsForClassLevel } from '../rulesEngine.js';
import type { ActionHandler } from './types.js';
import { characterAc } from '../armorClass.js';
import { regainItemCharges } from '../chargedItems.js';
import { resetFeatLongRestResources } from '../feats.js';
import { syncSubclassSpells } from '../subclassSpells.js';
import { updatePcActor } from './actor.js';

// The level that sizes a class resource pool: the character's levels in the
// SRD class, or, for a campaign-defined class whose feature list grants the
// pool (e.g. a "Warrior" with `rage`), their character level. 0 = no pool.
function poolLevel(c: Character, context: Context, srdClass: string, feature: string): number {
  const lvl = getClassLevel(c, srdClass);
  if (lvl > 0) return lvl;
  const custom = context.classFeatures?.[c.character_class] ?? [];
  return custom.includes(feature) ? c.level : 0;
}

// Channel Divinity pool size, including a campaign class granted the feature.
function cdPoolMax(c: Character, context: Context): number {
  const srd = channelDivinityUsesMax(c);
  if (srd > 0) return srd;
  const custom = context.classFeatures?.[c.character_class] ?? [];
  return custom.includes('channel_divinity') ? clericChannelDivinityUses(c.level) : 0;
}

// "You regain one expended use when you finish a Short Rest" (Rage, Wild
// Shape, Channel Divinity). An untouched pool (undefined) is already full.
function regainOne(current: number | undefined, max: number): number {
  return Math.min(max, (current ?? max) + 1);
}

/**
 * `short_rest`: SRD — spend Hit Dice to recover HP, refresh
 * short-rest class features. One per room (tracked via
 * `short_rested_rooms`) to keep encounter pacing meaningful — players
 * can't infinite-rest mid-dungeon.
 *
 * Each class branch below maps to a SRD short-rest recharge:
 * Fighter (Second Wind, Action Surge), Bard L5+ (Bardic Inspiration),
 * Monk (Ki), Druid (Wild Shape; Land subclass also gets Natural
 * Recovery), Cleric/Paladin (Channel Divinity), Battle Master
 * (Superiority Dice), Warlock (Pact slots). Species recharges:
 * Dragonborn breath weapon, Goliath large form, Orc adrenaline rush.
 */
export const handleShortRest: ActionHandler<{ type: 'short_rest' }> = (ctx) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only PCs can take a short rest.' };
  const { char } = ctx.actor;
  if (ctx.st.combat_active) {
    ctx.narrative = 'You cannot rest while in combat.';
    return;
  }
  if (!canRestInRoom(ctx.st, ctx.seed)) {
    ctx.narrative = 'You cannot rest here — an enemy is present.';
    return;
  }
  if ((ctx.st.short_rested_rooms ?? []).includes(ctx.roomId)) {
    ctx.narrative = 'You have already rested in this room.';
    return;
  }
  if ((char.hit_dice_remaining ?? 0) <= 0) {
    ctx.narrative = 'You have no hit dice remaining.';
    return;
  }
  if (char.hp >= char.max_hp) {
    ctx.narrative = 'You are already at full health.';
    return;
  }

  // SRD Potion of Vitality — a spent Hit Point Die restores its maximum.
  const hdHealed = Math.max(1, hitDieHealing(char, ctx.st));
  // SRD: a short rest is 1 hour — potion effects run down with it.
  const next = elapseCharPotionTime({ ...char }, 60);
  next.hp = Math.min(next.max_hp, next.hp + hdHealed);
  next.hit_dice_remaining = Math.max(0, (next.hit_dice_remaining ?? 1) - 1);
  ctx.st = elapsePotionTime(
    {
      ...ctx.st,
      short_rested_rooms: [...(ctx.st.short_rested_rooms ?? []), ctx.roomId],
      // SRD: a short rest is 1 hour. Advance the in-game clock (only reached on a
      // rest that actually happens — the guards above already returned otherwise).
      world_minute: (ctx.st.world_minute ?? 0) + 60,
    },
    60
  );

  // Short-rest resource refreshes. Multiclass: a Fighter / Cleric
  // short rest refreshes BOTH classes' short-rest pools — so use
  // `hasClass` (any class match), and use per-class levels for level-
  // gated refreshes (Channel Divinity at cleric L6, Bardic Inspiration
  // at bard L5).
  const srUses = { ...(next.class_resource_uses ?? {}) };
  if (next.species === 'dragonborn') delete srUses.breath_weapon_used;
  if (next.species === 'goliath') delete srUses.large_form_used;
  if (next.species === 'orc') delete srUses.adrenaline_rush_used;
  if (hasClass(next, 'fighter')) {
    delete srUses.second_wind;
    delete srUses.action_surge;
  }
  if (hasClass(next, 'bard') && getClassLevel(next, 'bard') >= 5) {
    delete srUses.bardic_inspiration;
  }
  if (hasClass(next, 'monk')) delete srUses.ki_points;
  const wsMax = wildShapeUsesMax(poolLevel(next, ctx.context, 'druid', 'wild_shape'));
  if (wsMax > 0) srUses.wild_shape = regainOne(srUses.wild_shape, wsMax);
  const rageLvl = poolLevel(next, ctx.context, 'barbarian', 'rage');
  if (rageLvl > 0) srUses.rage_uses = regainOne(srUses.rage_uses, rageUsesMax(rageLvl));
  // Arcane Recovery (Wizard) / Natural Recovery (Land Druid) are no longer
  // auto-applied on a short rest — the player chooses which slots to recover via
  // the interactive `recover_slots` action (surfaced as an out-of-combat choice
  // while available; see slotRecovery.ts). The once-per-long-rest gate
  // (`arcane_recovery_used` / `natural_recovery_used`) is stamped when used and
  // cleared by a long rest.
  let sorcerousRestNarr = '';
  if (
    hasClass(next, 'sorcerer') &&
    getClassLevel(next, 'sorcerer') >= 5 &&
    !(srUses.sorcerous_restoration_used ?? 0)
  ) {
    // SRD: Sorcerous Restoration (Sorcerer L5) — on a short rest, regain
    // expended Sorcery Points up to ⌊Sorcerer level / 2⌋; once per long rest.
    // SP max = Sorcerer level (the long-rest refill value).
    const sorcLvl = getClassLevel(next, 'sorcerer');
    const cur = srUses.sorcery_points ?? 0;
    const regain = Math.min(Math.floor(sorcLvl / 2), Math.max(0, sorcLvl - cur));
    if (regain > 0) {
      srUses.sorcery_points = cur + regain;
      srUses.sorcerous_restoration_used = 1;
      sorcerousRestNarr = ` ✨ Sorcerous Restoration — regained ${regain} sorcery point(s).`;
    }
  }
  const cdMax = cdPoolMax(next, ctx.context);
  if (cdMax > 0) srUses.channel_divinity = regainOne(srUses.channel_divinity, cdMax);
  delete srUses.colossus_slayer_used;
  // SRD Wizard Signature Spells — each free L3 cast recharges on a short OR
  // long rest. Keys are `signature_used_<spellId>`.
  for (const k of Object.keys(srUses)) if (k.startsWith('signature_used_')) delete srUses[k];
  if (hasClass(next, 'rogue')) delete srUses.stroke_of_luck; // Stroke of Luck — short OR long rest
  delete srUses.hat_of_many_spells_used; // SRD Hat of Many Spells — a Short or Long Rest
  delete srUses.dragon_orb_call_used; // SRD Dragon Orb — Call Dragons, again after an hour
  delete srUses.improve_fate_used; // SRD Boon of Fate — Improve Fate recharges on a short OR long rest
  delete srUses.acrobat_deflect_used; // SRD Quarterstaff of the Acrobat — Attack Deflection, short OR long rest
  if (hasClass(next, 'barbarian')) delete srUses.relentless_rage_used; // Relentless Rage DC resets to 10
  if (hasClass(next, 'warlock')) {
    // Warlock pact slots refresh on short rest. Multi-class warlock
    // separation isn't modeled yet (see services/multiclass.ts notes)
    // — uses warlock level for pact lookup.
    next.spell_slots_max = spellSlotsForClassLevel('warlock', getClassLevel(next, 'warlock'));
    next.spell_slots_used = {};
  }
  next.class_resource_uses = srUses;
  updatePcActor(ctx, next);

  const hdRemain = next.hit_dice_remaining;
  const shortRestFlavor = ctx.context.narratives.shortRest
    ? pick(ctx.context.narratives.shortRest)
        .replace(/{name}/g, next.name)
        .replace(/{hpGained}/g, String(hdHealed))
        .replace(/{hpNow}/g, String(next.hp))
        .replace(/{hpMax}/g, String(next.max_hp)) + ' '
    : '';
  ctx.narrative = `${shortRestFlavor}${next.name} takes a short rest, spending a d${next.hit_die ?? 8} — ${hdHealed} HP recovered (${hdRemain} hit ${hdRemain === 1 ? 'die' : 'dice'} remaining, now ${next.hp}/${next.max_hp}).${sorcerousRestNarr}`;
};

/**
 * `long_rest`: SRD — full HP, half-of-level hit dice back, all
 * spell slots restored, exhaustion -1, all conditions cleared (except
 * exhaustion which only drops by 1). One per session (tracked via
 * `state.long_rested`).
 *
 * Class-resource recharges: rage uses, wild shape, sorcery points, ki,
 * channel divinity. Per-rest flags cleared: action surge, second wind,
 * colossus slayer, sacred weapon. Species: human gets Heroic
 * Inspiration; orc/tiefling racial 1/long-rest uses reset.
 */
export const handleLongRest: ActionHandler<{ type: 'long_rest' }> = (ctx) => {
  if (ctx.actor.kind !== 'pc') return { rejected: 'Only PCs can take a long rest.' };
  const { safeIdx } = ctx.actor;
  if (ctx.st.combat_active) {
    ctx.narrative = 'You cannot rest while in combat.';
    return;
  }
  if (!canRestInRoom(ctx.st, ctx.seed)) {
    ctx.narrative = 'You cannot rest here — an enemy is present.';
    return;
  }
  if (ctx.st.long_rested ?? false) {
    ctx.narrative = 'You have already taken a long rest this session.';
    return;
  }
  // SRD: a creature can benefit from only one long rest per 24 hours (1440 min).
  const nowMinute = ctx.st.world_minute ?? 0;
  const lastLongRest = ctx.st.last_long_rest_minute;
  if (lastLongRest != null && nowMinute - lastLongRest < 1440) {
    ctx.narrative = "You can't take another long rest yet — only one per 24 hours.";
    return;
  }

  const restLines: string[] = [];
  const restedChars = ctx.st.characters.map((c) => {
    if (c.dead) return c;
    const recovered = Math.max(1, Math.floor(c.level / 2));
    const newHd = Math.min(c.level, (c.hit_dice_remaining ?? 0) + recovered);
    restLines.push(`${c.name}: HP ${c.hp}→${c.max_hp}, HD ${c.hit_dice_remaining ?? 0}→${newHd}`);
    // Pools are sized by the owning class's level, for every class the
    // character has (not only the primary one).
    const restoredUses: Record<string, number> = { ...(c.class_resource_uses ?? {}) };
    const rageLvl = poolLevel(c, ctx.context, 'barbarian', 'rage');
    if (rageLvl > 0) restoredUses.rage_uses = rageUsesMax(rageLvl);
    const wsMax = wildShapeUsesMax(poolLevel(c, ctx.context, 'druid', 'wild_shape'));
    if (wsMax > 0) restoredUses.wild_shape = wsMax;
    delete restoredUses.natural_recovery_used;
    delete restoredUses.wild_resurgence_slot_used; // SRD Wild Resurgence — once per Long Rest
    delete restoredUses.nature_magician_used; // SRD Archdruid Nature Magician — once per Long Rest
    const sorcLvl = poolLevel(c, ctx.context, 'sorcerer', 'sorcery_points');
    if (sorcLvl > 0) restoredUses.sorcery_points = sorcLvl;
    delete restoredUses.innate_sorcery_used; // Sorcerer Innate Sorcery — 2 uses back on a long rest
    delete restoredUses.dragon_wings_used; // Draconic Sorcery Dragon Wings — free use back on a long rest
    const monkLvl = poolLevel(c, ctx.context, 'monk', 'ki');
    if (monkLvl > 0) restoredUses.ki_points = monkLvl;
    const cdMax = cdPoolMax(c, ctx.context);
    if (cdMax > 0) restoredUses.channel_divinity = cdMax;
    delete restoredUses.action_surge;
    delete restoredUses.second_wind;
    delete restoredUses.colossus_slayer_used;
    delete restoredUses.sacred_weapon_active;
    delete restoredUses.lay_on_hands; // Paladin pool replenishes on a long rest
    delete restoredUses.indomitable; // Fighter Indomitable rerolls reset on a long rest
    delete restoredUses.hat_of_many_spells_used; // SRD Hat of Many Spells
    delete restoredUses.dragon_orb_call_used; // SRD Dragon Orb — Call Dragons
    delete restoredUses.improve_fate_used; // SRD Boon of Fate — Improve Fate resets on a long rest too
    delete restoredUses.acrobat_deflect_used; // SRD Quarterstaff of the Acrobat — Attack Deflection
    delete restoredUses.stroke_of_luck; // Rogue Stroke of Luck resets on a long rest too
    delete restoredUses.relentless_rage_used; // Barbarian Relentless Rage DC resets on a long rest too
    delete restoredUses.persistent_rage_used; // Barbarian Persistent Rage refresh available again after a long rest
    delete restoredUses.uncanny_metabolism_used; // Monk Uncanny Metabolism refresh available again after a long rest
    delete restoredUses.arcane_recovery_used; // Wizard Arcane Recovery available again after a long rest
    delete restoredUses.sorcerous_restoration_used; // Sorcerer Sorcerous Restoration available again after a long rest
    delete restoredUses.wholeness_of_body_used; // Monk Open Hand Wholeness of Body refreshes on a long rest
    delete restoredUses.divine_intervention_used; // Cleric Divine Intervention available again after a long rest
    delete restoredUses.overchannel_uses; // Evoker Overchannel — free first use resets after a long rest
    delete restoredUses.holy_nimbus_used; // Paladin Holy Nimbus — available again after a long rest
    delete restoredUses.intimidating_presence_used; // Berserker Intimidating Presence — free use back after a long rest
    delete restoredUses.dark_ones_luck; // Fiend Warlock Dark One's Own Luck — uses reset after a long rest
    delete restoredUses.magical_cunning_used; // Warlock Magical Cunning — available again after a long rest
    delete restoredUses.natures_veil_used; // Ranger Nature's Veil — all uses back after a long rest
    delete restoredUses.gift_of_protectors_used; // Warlock Gift of the Protectors — page works again
    // Warlock once-per-Long-Rest invocation spells (Gift of the Depths).
    for (const k of Object.keys(restoredUses)) {
      if (k.startsWith('invocation_used_')) delete restoredUses[k];
    }
    // Warlock Mystic Arcanum — each tier's free cast returns after a long rest.
    for (const k of Object.keys(restoredUses)) {
      if (k.startsWith('mystic_arcanum_')) delete restoredUses[k];
    }
    // Wizard Signature Spells — free L3 casts recharge on a long rest too.
    for (const k of Object.keys(restoredUses)) {
      if (k.startsWith('signature_used_')) delete restoredUses[k];
    }
    const newExhaustion = Math.max(0, (c.exhaustion_level ?? 0) - 1);
    const humanGrant = c.species === 'human';
    if (c.species === 'orc') delete restoredUses.relentless_endurance_used;
    if (c.species === 'tiefling') delete restoredUses.tiefling_rebuke_used;
    // SRD Land Druid Land's Aid uses — refills on long rest.
    // (RAW: Channel Nature is short-rest, but pansori MVP is
    // long-rest only.)
    if (c.subclass === 'land' && hasClass(c, 'druid')) {
      delete restoredUses.lands_aid_used;
      // SRD Circle of the Land Spells — choose a land type whenever you
      // finish a Long Rest; the choice reopens until one is made.
      delete restoredUses.circle_land_chosen;
    }
    const restoredUsesWithFeats = resetFeatLongRestResources(c, ctx.context, restoredUses);
    // SRD Life Drain — a Long Rest removes any reduction to the Hit Point
    // maximum, restoring `max_hp` and bringing the character to that full value.
    const restoredMaxHp = c.max_hp + (c.life_drain_reduction ?? 0);
    // SRD Mysterious Deck — the Fool's and Jester's 72 hours outlast a Long
    // Rest (8 hours of it pass).
    const REST_ROUNDS = 8 * 600;
    const lasting = ['deck_fool', 'deck_jester'].filter(
      (k) => c.conditions.includes(k) && (c.condition_durations?.[k] ?? 0) > REST_ROUNDS
    );
    const refreshed = {
      // A Long Rest clears every condition — a Giant Strength potion included.
      ...endGiantStrength(c),
      max_hp: restoredMaxHp,
      life_drain_reduction: 0,
      hp: restoredMaxHp,
      // SRD Mysterious Deck's Sun — 10 Temporary Hit Points at each dawn.
      temp_hp: c.sun_card ? 10 : 0,
      hit_dice_remaining: newHd,
      conditions: lasting,
      condition_durations: Object.fromEntries(
        lasting.map((k) => [k, (c.condition_durations?.[k] ?? 0) - REST_ROUNDS])
      ),
      condition_sources: Object.fromEntries(lasting.map((k) => [k, POTION_SOURCE])),
      class_resource_uses: restoredUsesWithFeats,
      exhaustion_level: newExhaustion,
      spell_slots_used: {},
      inspiration: humanGrant ? true : c.inspiration,
      // SRD Mage Armor — 8-hour duration, ends on long rest.
      // Shield of Faith is concentration so it'd normally end well
      // before a rest, but clear defensively.
      mage_armor_active: undefined,
      shield_of_faith_active: undefined,
      // SRD Death Ward — 8-hour duration, ends on long rest if not
      // consumed mid-day by a near-death intercept.
      death_ward_active: undefined,
      // SRD Raise Dead / Resurrection penalty decays by 1 per long
      // rest until it reaches 0. `undefined` once cleared so memory-
      // /serialization-conscious paths don't carry a useless 0 around.
      revive_d20_penalty:
        (c.revive_d20_penalty ?? 0) > 1 ? (c.revive_d20_penalty ?? 0) - 1 : undefined,
      // SRD movement modes — fly is the only one with purely
      // short-duration sources today (the Fly spell). Climb / swim
      // grants come from species traits / subclass features that
      // persist across rests, so they're NOT cleared here.
      fly_speed_ft: undefined,
      // SRD Oathbow — after a sworn enemy dies, a new oath waits for dawn.
      oath_fulfilled: undefined,
    };
    // Subclass always-prepared spells (also catches saves from before the
    // grant existed, and tiers unlocked since).
    syncSubclassSpells(refreshed);
    // SRD wands / staffs regain charges "daily at dawn" — at the Long Rest.
    const regained = regainItemCharges(refreshed, ctx.context.lootTable);
    if (regained.length) restLines.push(`${c.name}'s ${regained.join(', ')}`);
    // Recompute AC after clearing the magical buffs so the stored
    // `ac` field reflects the post-rest state.
    refreshed.ac = characterAc(refreshed, ctx.context.lootTable);
    return refreshed;
  });
  // SRD: a long rest is 8 hours. Advance the clock and stamp the completion
  // minute so the next long rest must wait 24h from here.
  const restedMinute = nowMinute + 480;
  ctx.st = {
    ...ctx.st,
    characters: restedChars,
    long_rested: true,
    world_minute: restedMinute,
    last_long_rest_minute: restedMinute,
    // A full rest refreshes the SRD forced-march budget (8h/day before fatigue).
    travel_minutes_today: 0,
    // SRD Legendary Resistance is N/Day; a day has passed.
    legendary_resistance_used: undefined,
    // SRD Druid Wild Companion — that familiar disappears on a Long Rest.
    // Item creatures (Figurines, Horn of Valhalla) revert at the Long Rest too.
    summoned_allies: (ctx.st.summoned_allies ?? []).filter((a) => !a.wild_companion && !a.fromItem),
  };
  updatePcActor(ctx, { ...restedChars[safeIdx] });
  const longRestFlavor = ctx.context.narratives.longRest
    ? pick(ctx.context.narratives.longRest).replace(/{party}/g, restLines.join('; ')) + ' '
    : '';
  ctx.narrative = `${longRestFlavor}The party takes a long rest. ${restLines.join('; ')}.`;
};
