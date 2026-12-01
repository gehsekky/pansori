import type { Character, StructuredAction } from '../../types.js';

/**
 * Declarative action-economy cost for each registered action. The
 * dispatcher pre-checks the budget before invoking the handler and
 * post-deducts on success — eliminating the per-handler boilerplate
 * (`if (action_used) { error }` + `turn_actions.action_used = true`)
 * and the latent "forgot to consume" bug class.
 *
 * Cost kinds:
 *
 *   'action'     — consumes the standard action slot. Pre-check
 *                  rejects with "You have already used your action
 *                  this turn." Post-deducts `action_used: true`.
 *   'bonusAction'— consumes the bonus action slot. Same pattern.
 *   'reaction'   — consumes the reaction slot. Same pattern.
 *   'managed'    — handler does its own bookkeeping. Dispatcher does
 *                  nothing. Used by:
 *                    • variable-cost handlers (`cast_spell` may be
 *                      action OR bonus, `use_class_feature` varies per
 *                      feature, `attack` is free under Extra Attack,
 *                      `two_weapon_attack` depends on Nick property),
 *                    • multi-step handlers that pay the cost at a
 *                      specific point in their logic (e.g. consumable
 *                      use that becomes bonus-or-action based on item),
 *                    • free actions (`pass`, `examine`, `move`, etc.)
 *                      that don't touch action economy at all.
 *
 * Replace-with transformers (`attack_npc → attack`) keep 'managed'
 * because the bubbled-up action pays its own cost when re-dispatched.
 *
 * Delegate-to wrappers (`use_reaction → readied action`) declare the
 * outer cost ('reaction') so the dispatcher deducts the reaction
 * slot; the inner action pays whatever its own cost declaration says
 * when delegateTo's nested dispatchAction call runs.
 */
export type ActionCost = 'action' | 'bonusAction' | 'reaction' | 'managed';

export const ACTION_COSTS: Record<StructuredAction['type'], ActionCost> = {
  // Fixed action-cost handlers — dispatcher pre-checks + post-deducts.
  // Validation early-exits return `{ rejected: ... }` to skip deduction;
  // post-validation failure paths (e.g. shove vs prone-immune target)
  // return void so the cost lands (RAW: the action was committed).
  dodge: 'action',
  disengage: 'action',
  hide: 'action',
  dash: 'action',
  help: 'action',
  ready: 'action',
  sneak: 'action',
  disarm_trap: 'action',
  throw_item: 'action',
  grapple: 'action',
  shove: 'action',
  try_escape_grapple: 'action',
  familiar_attack: 'action',
  familiar_quick_attack: 'bonusAction',

  // Reaction-cost handlers.
  use_reaction: 'reaction',

  // Everything else stays self-managed.
  // Free / variable / out-of-combat — handler manages itself.
  pass: 'managed',
  end_turn: 'managed',
  continue: 'managed',
  spend_inspiration: 'managed',
  level_up_class: 'managed',
  stand_up: 'managed',
  apply_asi: 'managed',
  take_feat: 'managed',
  select_subclass: 'managed',
  choose_fighting_style: 'managed',
  choose_expertise: 'managed',
  choose_bonus_skill: 'managed',
  choose_magical_discovery: 'managed',
  choose_lessons_feat: 'managed',
  choose_feat_spell: 'managed',
  choose_weapon_mastery: 'managed',
  learn_spell: 'managed',
  choose_hunter_option: 'managed',
  choose_metamagic: 'managed',
  choose_elemental_affinity: 'managed',
  choose_blessed_strikes: 'managed',
  choose_divine_order: 'managed',
  choose_primal_order: 'managed',
  choose_elemental_fury: 'managed',
  choose_spell_mastery: 'managed',
  choose_signature_spell: 'managed',
  choose_evocation_savant: 'managed',
  choose_fiendish_resilience: 'managed',
  choose_mystic_arcanum: 'managed',
  memorize_spell: 'managed',
  // Lay on Hands self-manages its bonus-action cost (in combat only) so it
  // stays usable out of combat regardless of a lingering bonus_action_used.
  lay_on_hands: 'managed',
  set_active_character: 'managed',
  prepare_spells: 'managed',
  attune: 'managed',
  de_attune: 'managed',
  short_rest: 'managed',
  long_rest: 'managed',
  recover_slots: 'managed',
  death_save: 'managed',
  talk: 'managed',
  talk_response: 'managed',
  conversation_back: 'managed',
  end_conversation: 'managed',
  buy: 'managed',
  enter_shop: 'managed',
  exit_shop: 'managed',
  enter_leveling: 'managed',
  exit_leveling: 'managed',
  marker_move: 'managed', // out-of-combat map movement; no combat action economy
  set_pace: 'managed', // SRD Travel Pace stance — free, out of combat
  sell: 'managed', // vendor pane — out-of-combat trade, no action economy
  teleport_to: 'managed', // resolves the town-teleport interstitial (slot already spent)
  cancel_teleport: 'managed', // abandons the interstitial (the slot stays spent)
  approach: 'managed', // out-of-combat walk up to a loot/object token
  accept_quest: 'managed',
  complete_quest: 'managed',
  loot: 'managed',
  use: 'managed',
  interact_object: 'managed',
  examine: 'managed',
  attack_npc: 'managed',
  influence: 'managed',
  study: 'managed',
  two_weapon_attack: 'managed',
  item_power: 'managed', // free or a Bonus Action, per power
  bonus_weapon_attack: 'managed', // Scimitar of Speed — spends the Bonus Action itself
  use_lands_aid: 'managed',
  grid_move: 'managed',
  // SRD Mounted Combat — mounting/dismounting costs half your Speed of
  // movement, deducted from movement_used inside the handlers, so the action
  // economy is self-managed (no action/bonus-action spend).
  mount: 'managed',
  dismount: 'managed',
  // RE-4 — move_zone self-manages its cost (bonus action OR action per the
  // spell's zoneMoveCost), so the dispatcher leaves the economy to the handler.
  move_zone: 'managed',
  // SRD Sphere of Annihilation — seizing is a Magic action; driving it is a
  // Bonus Action (the Talisman's move a Magic action). Each handler pays its own.
  sphere_control: 'managed',
  sphere_move: 'managed',
  // RE-4 — recurring_spell_attack self-manages its cost (bonus action for
  // Spiritual Weapon, action for Vampiric Touch).
  recurring_spell_attack: 'managed',
  // SRD Dragon's Breath — the handler consumes the holder's action itself.
  use_breath: 'managed',
  jump: 'managed',
  resolve_reaction: 'managed',
  attack: 'managed',
  cast_spell: 'managed',
  use_class_feature: 'managed',
  // SRD Haste wrapper — bookkeeping handled inside the handler
  // (validates hasted state, marks haste_extra_action_used, clears
  // action_used for the inner action). The inner action pays its
  // own cost during the nested dispatchAction call.
  haste_extra_action: 'managed',
  // RAW player-command for a summon — the bonus action is the cost; the
  // handler just records the commanded target on the summon entity.
  command_summon: 'bonusAction',
  // BE-internal enemy sub-attack — no PC action economy (the enemy-turn
  // loop owns the multiattack budget); the dispatcher's PC-only
  // checkBudget/deductCost no-op for enemy actors anyway.
  enemy_attack: 'managed',
  // BE-internal enemy spell resolution — same rationale as enemy_attack.
  enemy_cast: 'managed',
  // BE-internal enemy approach/move — same rationale as enemy_attack.
  enemy_move: 'managed',
};

const BUDGET_ERRORS: Record<Exclude<ActionCost, 'managed'>, string> = {
  action: 'You have already used your action this turn.',
  bonusAction: 'You have already used your bonus action this turn.',
  reaction: 'You have already used your reaction this turn.',
};

/**
 * If `cost` would exceed `char`'s remaining budget, returns the user-
 * facing narrative explaining why. Otherwise returns `null` (proceed).
 */
export function checkBudget(char: Character, cost: ActionCost): string | null {
  if (cost === 'managed') return null;
  const flags = char.turn_actions;
  if (cost === 'action' && flags?.action_used) return BUDGET_ERRORS.action;
  if (cost === 'bonusAction' && flags?.bonus_action_used) return BUDGET_ERRORS.bonusAction;
  if (cost === 'reaction' && flags?.reaction_used) return BUDGET_ERRORS.reaction;
  // SRD Slow — "It can't take reactions."
  if (cost === 'reaction' && (char.conditions ?? []).includes('slowed')) {
    return "You are Slowed — you can't take reactions this turn.";
  }
  return null;
}

/**
 * Returns a new Character with the relevant action-economy flag set.
 * No-op for 'managed' (handler did its own bookkeeping).
 */
export function deductCost(char: Character, cost: ActionCost): Character {
  if (cost === 'managed') return char;
  const turn = char.turn_actions ?? {};
  switch (cost) {
    case 'action':
      return { ...char, turn_actions: { ...turn, action_used: true } };
    case 'bonusAction':
      return { ...char, turn_actions: { ...turn, bonus_action_used: true } };
    case 'reaction':
      return { ...char, turn_actions: { ...turn, reaction_used: true } };
  }
}
