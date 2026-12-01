// Cross-cutting types live in src/shared/types.ts (single source of
// truth) and are synced into this workspace by `npm run sync-types`.
// Re-export here so external importers can keep using these names from
// `./types`; the internal `import type { ... }` line below also brings
// them into this file's own scope so the workspace-only interfaces
// can reference them.
export * from './shared-types.js';
import type {
  AbilityKey,
  Background,
  CampaignState,
  CampaignTheme,
  ChoiceDirection,
  ChoiceKind,
  CombatEntity,
  CombatEvent,
  ConditionName,
  CoverLevel,
  EquipSlot,
  Faction,
  FactionThresholds,
  FloorType,
  GameChoice,
  GridPos,
  NpcAttitude,
  NpcTemplate,
  PendingReaction,
  PlacedNpc,
  Quest,
  QuestProgress,
  QuestStatus,
  QuestStep,
  RoomObject,
  StructuredAction,
  TerrainArtMap,
  TerrainCell,
  WeaponMastery,
} from './shared-types.js';

// ─── Structured actions ───────────────────────────────────────────────────────

// `AbilityKey` is re-exported from ./shared-types (see src/shared/types.ts).

// `StructuredAction` is re-exported from ./shared-types (see src/shared/types.ts).

// `ChoiceDirection` is re-exported from ./shared-types (see src/shared/types.ts).
// `ChoiceKind` is re-exported from ./shared-types (see src/shared/types.ts).

// `GameChoice` is re-exported from ./shared-types (see src/shared/types.ts).

export interface Theme {
  pageBg: string;
  cardBg: string;
  font: string;
  primary: string;
  mid: string;
  dim: string;
  dimDark: string;
  border: string;
  separator: string;
  itemColor: string;
  hpHigh: string;
  hpMid: string;
  hpLow: string;
  title: string;
}

export interface CharClass {
  id: string;
  desc: string;
}

// `Background` is re-exported from ./shared-types (see src/shared/types.ts).

// `LootItem` is re-exported from ./shared-types (see src/shared/types.ts).

// `WeaponMastery` is re-exported from ./shared-types (see src/shared/types.ts).

// Slim spell shape the FE needs for the Magic Initiate spell picker
// and (eventually) the spell prep / scroll-write UX. Mirrors the BE
// Spell type but drops the runtime-execution fields (resolveOnHit,
// resolveOnSave, etc.) the FE never reads. Carries the `spellList`
// tag so the picker can filter by 'arcane' / 'divine' / 'primal'.
export interface SpellSummary {
  id: string;
  name: string;
  level: number;
  desc: string;
  spellList: Array<'arcane' | 'divine' | 'primal'>;
}

// Slim feat shape the FE needs to know which origin feats require a
// chooser at character creation. Mirrors the BE Feat type but drops
// take-time handlers. The `effect` discriminator is kept so the FE
// can dispatch (today only `extra-cantrips-and-l1` routes to a UI).
export interface FeatSummary {
  id: string;
  name: string;
  desc: string;
  effect: { kind: string; [k: string]: unknown };
}

export interface FrontendContext {
  id: string;
  // Internal-testing campaign: excluded from the player-facing campaign picker.
  // Still launchable via the `?campaign=<id>` URL override.
  hidden?: boolean;
  displayName: string;
  tagline: string;
  previewArt: string;
  classes: CharClass[];
  theme: Theme;
  itemDescs: Record<string, string>;
  art: Record<string, string>;
  classPrimaryStats: Record<string, string>;
  classSkills: Record<string, string[]>;
  classFeatures?: Record<string, string[]>;
  backgrounds?: Background[];
  // Authoring hint mirrored from the backend context. Shown on the character
  // creation screen so players know what the encounters are tuned for.
  recommendedPartySize?: number;
  // Per-campaign class composition the auto-fill button uses. Falls back to a
  // generic size-based template when unset (Fighter/Cleric/Rogue for 3, etc.).
  recommendedComposition?: string[];
  // Fixed party members (name + class) auto-populated + locked at creation.
  requiredMembers?: { name: string; cls: string }[];
  // The level the party is built at on a new game (default 1). Drives the
  // creation flow's level-up + spell scaling; surfaced so the UI can show it.
  recommendedStartingLevel?: number;
}

// ─── Character (per-character state) ─────────────────────────────────────────

export interface Character {
  id: string;
  name: string;
  character_class: string;
  // Cosmetic identity; absent = unspecified. Drives narration pronouns.
  gender?: 'male' | 'female' | 'nonbinary';
  portrait_url: string | null;
  hp: number;
  max_hp: number;
  ac: number;
  str: number;
  dex: number;
  con: number;
  int: number;
  wis: number;
  cha: number;
  xp: number;
  level: number;
  gold: number;
  inventory: Array<{
    instance_id: string;
    id: string;
    name: string;
    desc?: string;
    [key: string]: unknown;
  }>;
  equipment: Partial<Record<EquipSlot, string>>;
  conditions: string[];
  condition_durations: Record<string, number>;
  death_saves: { successes: number; failures: number };
  stable: boolean;
  dead: boolean;
  died_at_round?: number;
  turn_actions: {
    action_used: boolean;
    bonus_action_used: boolean;
    reaction_used: boolean;
    free_interaction_used: boolean;
    dodging?: boolean;
    disengaged?: boolean;
    // Fighter Tactical Shift — free, no-Opportunity-Attack movement (ft).
    tactical_shift_ft?: number;
    reckless?: boolean;
    leveled_spell_cast?: boolean;
    quickened_used?: boolean;
    inspiration_pending?: boolean;
    cunning_strike_pending?: 'trip' | 'poison' | 'withdraw' | 'disarm';
    movement_budget_remaining?: number;
    readied_action?: { trigger: string; action: StructuredAction };
    monk_free_used?: boolean;
    monk_stunning_strike_used?: boolean;
    tactical_master_mastery?: 'push' | 'sap' | 'slow';
  };
  initiative_roll: number | null;
  hit_die: number;
  hit_dice_remaining: number;
  class_resource_uses: Record<string, number>;
  asi_pending: boolean;
  exhaustion_level: number;
  background_id: string | null;
  skill_proficiencies: string[];
  tool_proficiencies: string[];
  spell_slots_max: Record<number, number>;
  spell_slots_used: Record<number, number>;
  spells_known: string[];
  armor_proficiencies: string[];
  weapon_proficiencies: string[];
  weapon_masteries?: string[];
  // Pending level-up picks owed (server-set; the FE badge mirrors them so an
  // eligible member is discoverable). `asi_pending` (above) is the ASI case.
  weapon_mastery_pending?: number;
  spells_to_learn?: number;
  bardic_inspiration_die?: string;
  wild_shape_form?: string;
  attuned_items: string[]; // instance_ids of attuned magic items (max 3)
  concentrating_on?: {
    spellId: string;
    condition?: string;
    // Round budget for the active concentration spell — ticks down each
    // round wrap and the spell ends when it hits 0. Mirrors the backend
    // Character.concentrating_on shape (src/backend/src/types.ts:468).
    rounds_left?: number;
  } | null;
  subclass?: string;
  speed?: number;
  // Alternate movement speeds (feature grants) — the reachable-cell highlight
  // mirrors the engine's climb/swim cost waivers from these.
  climb_speed_ft?: number;
  swim_speed_ft?: number;
  feats?: string[];
  expertise_skills?: string[];
  prepared_spells?: string[];
  charmer_id?: string;
  darkvision_ft?: number;
  temp_hp?: number;
  inspiration?: boolean;
  hide_dc?: number;
  condition_sources?: Record<string, string>;
  species?: string;
  // Multiplayer ownership: the userId of the human controlling this PC.
  // Mirror of the backend Character.owner_user_id — see BE types for the
  // long explanation.
  owner_user_id?: string;
}

// ─── NPC system ───────────────────────────────────────────────────────────────

// `NpcAttitude` is re-exported from ./shared-types (see src/shared/types.ts).

// `NpcShopEntry` is re-exported from ./shared-types (see src/shared/types.ts).

// `NpcDialogueResponse` is re-exported from ./shared-types (see src/shared/types.ts).

// `NpcTemplate` is re-exported from ./shared-types (see src/shared/types.ts).

// `PlacedNpc` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── Game state (world/party container) ──────────────────────────────────────

// `PendingShieldReaction` is re-exported from ./shared-types (see src/shared/types.ts).

// `PendingHellishRebukeReaction` is re-exported from ./shared-types (see src/shared/types.ts).

// `PendingCounterspellReaction` is re-exported from ./shared-types (see src/shared/types.ts).

// `PendingReaction` is re-exported from ./shared-types (see src/shared/types.ts).

// Structured combat events — see backend/types.ts for the canonical
// definition + narrative-vs-mechanics rationale.
// `CombatEvent` is re-exported from ./shared-types (see src/shared/types.ts).

export interface GameState {
  // SRD Sphere of Annihilation — per room: where the sphere hovers now (absent ⇒
  // the room object's authored cell) and who controls it, since which round.
  annihilation_spheres?: Record<
    string,
    { pos: GridPos; controllerId?: string; controlRound?: number }
  >;
  // Party
  characters: Character[];
  active_character_id: string;

  // World
  current_room: string;
  visited_rooms: string[];
  enemies_killed: string[];
  loot_taken: string[];

  // Combat (party-level)
  combat_active: boolean;
  // When set, a fight just resolved — the FE shows a "Continue" gate instead of
  // auto-switching back to exploration. Cleared by the `continue` action.
  combat_over_pending?: boolean;
  initiative_order: Array<{ id: string; roll: number; is_enemy: boolean }>;
  initiative_idx: number;

  // Logging
  run_log: Array<{ character_id: string; action: string; narrative: string }>;
  room_log: string[];
  last_choices?: GameChoice[];

  // Rest tracking
  short_rested_rooms: string[];
  long_rested: boolean;

  // NPC state
  npc_attitudes: Record<string, NpcAttitude>;
  npc_talked: string[];

  // Trap state
  traps_triggered: string[];
  traps_disarmed: string[];

  // Object interaction — keys are "roomId:objectId"
  objects_searched: string[];

  // Script engine flags
  flags: Record<string, boolean | string | number>;

  // Grid combat (campaign dungeons only)
  entities?: CombatEntity[];
  movement_used?: Record<string, number>;
  // Each PC's effective Speed (ft), derived by the backend.
  speed_ft?: Record<string, number>;
  help_target_id?: string;
  surprised?: string[];
  metamagic_active?: string;
  cutting_words_penalty?: number;
  round?: number;

  // Reactive spell window — see backend PendingReaction.
  pending_reaction?: PendingReaction;

  // Active NPC conversation — see backend GameState. When set (out of combat,
  // in the NPC's room), the dedicated ConversationPanel renders `prompt` + the
  // `kind:'conversation'` choices. `nodePath` = stable node ids from the root.
  active_conversation?: { npcId: string; roomId: string; nodePath: string[]; prompt: string };

  // Vendor pane nested under the conversation — see backend GameState. When set
  // (out of combat, in the NPC's room), the VendorPanel renders the NPC's wares
  // (`kind:'vendor'` buy choices) + a Back control, in place of the dialogue.
  active_shop?: { npcId: string; roomId: string };

  // Leveling pane — see backend GameState. When set (out of combat), the
  // LevelingPanel renders the active member's level-up cascade (`kind:'leveling'`
  // choices) + a Back control. When unset but `kind:'leveling'` enter_leveling
  // entries are present, the panel renders the party roster instead.
  active_leveling?: { characterId: string };

  // Structured combat event log — see backend CombatEvent. Mirror of state.
  combat_log?: CombatEvent[];

  // Campaign overlay
  current_location_id?: string;
  current_district_id?: string;
  campaign_flags?: Record<string, boolean | string | number>;
  quest_progress?: QuestProgress[];
  faction_rep?: Record<string, number>;
  // In-game clock: total elapsed in-world minutes since campaign start (Day 1
  // 08:00 == 480). Formatted for display via lib/gameClock.
  world_minute?: number;
  // Minutes of overland travel since the last long rest — drives SRD forced-
  // march fatigue (engine-side). Reset to 0 by a long rest.
  travel_minutes_today?: number;

  // 3-level grid map (regional → town → local). `map_level` is which grid the
  // party is on; `marker_pos` is the single party-marker cell. Mirror of the BE
  // GameState fields; the FE resolves the active grid from the seed + these.
  map_level?: MapLevel;
  current_region_id?: string;
  current_town_id?: string;
  marker_pos?: GridPos;
  // Regions the party has entered (regionEnter narration fires on first
  // entry only). Mirror of the BE field.
  visited_regions?: string[];
  // Fog of war — permanently-revealed "x,y" cells per grid id (region id for the
  // overland map). The party can only travel to revealed cells. Regional-only.
  revealed_cells?: Record<string, string[]>;
  // Parent-grid bookmarks — where the marker sat on the level above (set on
  // descend). The map overlay's zoom-out reads these to render the region/town
  // the party came from. Mirror of the BE fields.
  region_marker_pos?: GridPos;
  town_marker_pos?: GridPos;

  // Choice-dimming memory — keys of choices already clicked this
  // adventure. Mirror of the backend field.
  seen_choices?: string[];

  // Which act the party is in (campaigns with an act graph). Mirror of the BE
  // field; the FE only reads it to know the campaign is mid-arc.
  current_act?: string;
  // Set when the party enters a terminal act — the campaign is resolved. The FE
  // shows an ending screen (mirrors the escaped screen). Mirror of the BE field.
  campaign_outcome?: { outcome: string; text?: string };
}

// `RoomObject` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── 3-level grid map (regional → town → local) ────────────────────────────────
// Mirror of the backend map types (src/backend/src/types.ts). The FE only
// receives the seed (not the campaign), so the seed carries the grid
// definitions and the FE resolves the active grid client-side (lib/activeGrid).

export type MapLevel = 'regional' | 'town' | 'local';

// A per-cell room connection on a local grid.
export interface RoomExit {
  pos: GridPos;
  toRoomId?: string; // omitted when `ascends`
  entrancePos?: GridPos; // arrival cell in `toRoomId`
  label?: string;
  ascends?: boolean; // leave the site → back to town / region
}

// A transition cell on the regional grid.
export interface MapSite {
  id: string;
  name: string;
  pos: GridPos;
  kind: 'town' | 'local';
  townId?: string;
  entryRoomId?: string;
  desc?: string;
  // Narration hook — fired by the backend on every landing; mirrored here
  // for seed parity only.
  onEnter?: string;
  // Overland glyph for a `local` site (dungeon): a game-icons.net icon name.
  // Omitted ⇒ a default dungeon icon. Towns use the village glyph regardless.
  icon?: string;
}

export interface Region {
  id: string;
  name: string;
  desc?: string;
  // Narration hook (first entry) — backend-fired; seed parity only.
  onEnter?: string;
  feetPerSquare: number;
  gridWidth: number;
  gridHeight: number;
  terrain?: TerrainCell[];
  obstacles?: GridPos[];
  difficultTerrain?: GridPos[];
  startPos: GridPos;
  sites: MapSite[];
  encounterTable?: string[];
  encounterChance?: number;
}

// A transition cell on a town grid.
export interface MapVenue {
  id: string;
  name: string;
  pos: GridPos;
  kind: 'interior' | 'gate';
  entryRoomId?: string;
  desc?: string;
}

export interface Town {
  id: string;
  name: string;
  desc?: string;
  feetPerSquare: number;
  gridWidth: number;
  gridHeight: number;
  terrain?: TerrainCell[];
  obstacles?: GridPos[];
  startPos: GridPos;
  venues: MapVenue[];
  // Cosmetic ground texture for the town's bare cells (mirror of BE Town.floor).
  floor?: FloorType;
}

// The normalized grid the party marker is on (mirror of mapEngine.ActiveGrid),
// computed by lib/activeGrid from the seed + state.
export interface MapTransition {
  pos: GridPos;
  kind: 'site' | 'venue' | 'room_exit' | 'ascend';
  label: string;
  toTownId?: string;
  toRoomId?: string;
  entrancePos?: GridPos;
  ascendTo?: 'town' | 'region';
  // Overland glyph for a local `site` (dungeon): a game-icons.net icon name,
  // carried through from the MapSite. Omitted ⇒ a default dungeon icon.
  icon?: string;
}

export interface ActiveGrid {
  level: MapLevel;
  id: string;
  name: string;
  width: number;
  height: number;
  feetPerSquare: number;
  // Typed terrain for the current grid (empty for grids that don't author it,
  // e.g. local rooms). Impassable terrain is also folded into `obstacles`.
  terrain: TerrainCell[];
  obstacles: GridPos[];
  transitions: MapTransition[];
  startPos: GridPos;
  // Cosmetic floor texture for a local room (undefined on region/town grids).
  // Mirror of mapEngine.ActiveGrid.floor.
  floor?: FloorType;
}

// `FloorType` is re-exported from ./shared-types (see src/shared/types.ts) —
// the terrain-art skin remaps + tints floors campaign-wide.

export interface Seed {
  context_id: string;
  world_name: string;
  ship_name: string;
  intro: string;
  rooms: Array<{
    id: string;
    name: string;
    desc: string;
    objects?: RoomObject[];
    lighting?: 'bright' | 'dim' | 'dark' | 'sunlight';
    // Static obstacles (columns, walls, debris) — render-only on the FE,
    // the engine reads these from the matching BE Room for cover and to
    // block movement through these cells.
    obstacles?: GridPos[];
    difficultTerrain?: GridPos[];
    // Climb/swim cells (2× movement without the matching speed) — the
    // reachable-cell highlight mirrors the engine's pricing from these.
    climbTerrain?: GridPos[];
    swimTerrain?: GridPos[];
    // Cosmetic terrain paint for the combat grid — no mechanics (see BE Room.terrain).
    terrain?: TerrainCell[];
    // Local-room grid fields (3-level map). Mirror of the BE Room grid fields.
    gridWidth?: number;
    gridHeight?: number;
    feetPerSquare?: number;
    entryPos?: GridPos;
    exits?: RoomExit[];
    // Cosmetic local-room floor texture (mirror of BE Room.floor).
    floor?: FloorType;
  }>;
  enemies?: Record<string, Array<{ id: string; name: string; hp: number; ac: number }>>;
  loot?: Record<string, unknown>;
  npcs?: Record<string, PlacedNpc>;
  // 3-level grid map definitions (copied from the campaign at seed time).
  regions?: Region[];
  towns?: Town[];
  // Campaign terrain-art overrides (type → TERRAIN_TILES id), snapshotted at
  // seed time — GridMapView skins its tiles from this.
  terrain_art?: TerrainArtMap;
  // Campaign visual theme (PARTIAL — merged over the donor context's base
  // theme when the seed loads).
  theme?: CampaignTheme;
  // Campaign-wide DEFAULT combat grid size (mirror of BE Context.gridWidth/Height,
  // snapshotted into the seed) — the fallback GridCombatView uses for a room with
  // no size of its own, so the drawn grid matches the server's combatGridDims.
  gridWidth?: number;
  gridHeight?: number;
}

export interface Session {
  id: string;
  character_name: string;
  character_class: string;
  status: string;
  portrait_url: string | null;
  seed: Seed;
  state: GameState;
  // Multiplayer (PR 4): the userId of the original creator (the host).
  // Stays populated as the single point of authority for delete + token
  // rotation + assign-character. Non-host participants see this to know
  // whose session they're in.
  user_id?: string;
  // Multiplayer (PR 4): shareable token. URL form: ?join=<token>.
  // Host can rotate via api.rotateInvite. NULL on pre-MP sessions
  // until the host opens the invite dialog and triggers a rotate.
  invite_token?: string | null;
  // Multiplayer race detection: monotonically increasing per session.
  // Bumped on every successful takeAction. The client sends its
  // last-known value with each action; the server returns 409 on
  // mismatch (stale state). Optional for pre-MP sessions that load
  // before the migration runs.
  turn_seq?: number;
}

export interface SessionSummary {
  id: string;
  // Leader display fields derived from `state.characters[0]` on the server.
  // Stay populated for backward compat with the session-list rendering.
  character_name: string;
  character_class: string;
  portrait_url: string | null;
  // Total party size (1-4). Used to render "& N companions" when > 1.
  party_size: number;
  status: string;
  context_id: string;
  created_at: string;
  updated_at: string;
}

// `ConditionName` is re-exported from ./shared-types (see src/shared/types.ts).

// `CoverLevel` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── Grid combat ─────────────────────────────────────────────────────────────

// `GridPos` is re-exported from ./shared-types (see src/shared/types.ts).

// `CombatEntity` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── Quest system ─────────────────────────────────────────────────────────────

// `QuestStatus` is re-exported from ./shared-types (see src/shared/types.ts).

// `QuestStep` is re-exported from ./shared-types (see src/shared/types.ts).

// `Quest` is re-exported from ./shared-types (see src/shared/types.ts).

// `QuestProgress` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── Faction system ───────────────────────────────────────────────────────────

// `FactionThresholds` is re-exported from ./shared-types (see src/shared/types.ts).

// `Faction` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── Campaign state ───────────────────────────────────────────────────────────

// `CampaignState` is re-exported from ./shared-types (see src/shared/types.ts).

// ─── Locations ────────────────────────────────────────────────────────────────

// ─── Campaign metadata (delivered alongside session payload) ─────────────────

export interface CampaignMeta {
  // The campaign's display name (campaigns.name) — drives the game header
  // for DB-born campaigns, which have no code theme title of their own.
  displayName?: string | null;
  quests: Quest[];
  factions: Faction[];
  // Act id → display name, in campaign order — the quest-log modal groups
  // quests by act. Optional: older session payloads predate it.
  acts?: Array<{ id: string; name: string }>;
}
