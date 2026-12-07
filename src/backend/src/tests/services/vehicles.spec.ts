// SRD 5.2.1 Mounts and Vehicles — the drawn and large vehicles are in the
// catalog with their table statistics, and a party carrying a boat (a Rowboat,
// or a Folding Boat) can cross water on the regional map at the boat's speed.

import type { CampaignData, GameState, Room } from '../../types.js';
import { activeGrid, resolveMarkerMove } from '../../services/mapEngine.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAMPAIGN_SECTION_SCHEMAS } from '../../routes/schemas.js';
import { SRD_ITEMS } from '../../campaignData/srd/items.js';
import { partyBoatMph } from '../../types.js';

afterEach(() => vi.restoreAllMocks());

describe('SRD vehicles in the catalog', () => {
  it('lists every drawn vehicle with its SRD weight and cost, carried at no weight', () => {
    const table: Array<[string, number, number]> = [
      ['carriage', 600, 100],
      ['cart', 200, 15],
      ['chariot', 100, 250],
      ['sled', 300, 20],
      ['wagon', 400, 35],
    ];
    for (const [id, lb, gp] of table) {
      const v = SRD_ITEMS[id];
      expect(v.vehicle).toEqual({ kind: 'drawn', weightLb: lb });
      expect(v.value).toBe(gp);
      expect(v.weight).toBe(0);
    }
  });

  it('lists every large vehicle with the Airborne and Waterborne Vehicles stats', () => {
    expect(SRD_ITEMS.airship.vehicle).toEqual({
      kind: 'airborne',
      mph: 8,
      crew: 10,
      passengers: 20,
      cargoTons: 1,
      ac: 13,
      hp: 300,
    });
    expect(SRD_ITEMS.galley.vehicle).toMatchObject({ mph: 4, crew: 80, damageThreshold: 20 });
    expect(SRD_ITEMS.keelboat.vehicle).toMatchObject({ mph: 1, crew: 1, cargoTons: 0.5 });
    expect(SRD_ITEMS.longship.vehicle).toMatchObject({ mph: 3, passengers: 150, hp: 300 });
    expect(SRD_ITEMS.sailing_ship.vehicle).toMatchObject({ mph: 2, cargoTons: 100 });
    expect(SRD_ITEMS.warship.vehicle).toMatchObject({ mph: 2.5, crew: 60, hp: 500 });
    expect(SRD_ITEMS.galley.value).toBe(30000);
    // Only the Rowboat is light enough to carry.
    expect(SRD_ITEMS.rowboat.weight).toBe(100);
    expect(SRD_ITEMS.rowboat.vehicle).toMatchObject({ mph: 1.5, ac: 11, hp: 50 });
    expect(SRD_ITEMS.warship.weight).toBe(0);
    expect(SRD_ITEMS.galley.desc).toContain('damage threshold 20');
  });

  it('passes the campaign loot schema', () => {
    const ids = ['wagon', 'rowboat', 'airship', 'keelboat'];
    const r = CAMPAIGN_SECTION_SCHEMAS.customItems.safeParse(ids.map((id) => SRD_ITEMS[id]));
    expect(r.success).toBe(true);
  });
});

describe('crossing water by boat', () => {
  const rooms: Room[] = [];
  // A 1-mile-square region: the party at (0,0), a lake along column 1.
  const campaign: CampaignData = {
    world_name: 'Lakes',
    intro: '',
    rooms,
    regions: [
      {
        id: 'reg1',
        name: 'Lakeland',
        feetPerSquare: 5280,
        gridWidth: 3,
        gridHeight: 3,
        startPos: { x: 0, y: 0 },
        sites: [],
        terrain: [0, 1, 2].map((y) => ({ pos: { x: 1, y }, type: 'water' as const })),
      },
    ],
  };
  const pc = (items: string[], dead = false) => ({
    dead,
    conditions: [] as string[],
    condition_durations: {},
    inventory: items.map((id, i) => ({ id, instance_id: `i${i}`, name: id })),
  });
  const party = (...chars: ReturnType<typeof pc>[]): GameState =>
    ({
      map_level: 'regional',
      current_region_id: 'reg1',
      marker_pos: { x: 0, y: 0 },
      visited_rooms: [],
      characters: chars,
    }) as unknown as GameState;

  it('water blocks a party without a boat', () => {
    const st = party(pc(['rope_hempen']));
    expect(activeGrid(campaign, rooms, st)!.obstacles).toContainEqual({ x: 1, y: 0 });
    expect(resolveMarkerMove(campaign, rooms, st, { x: 2, y: 0 }).rejected).toBeTruthy();
  });

  it('a carried Rowboat opens the water, crossed at 1½ mph with no travel pace', () => {
    const st = { ...party(pc(['rowboat'])), travel_pace: 'fast' } as GameState;
    expect(activeGrid(campaign, rooms, st)!.obstacles).not.toContainEqual({ x: 1, y: 0 });
    const r = resolveMarkerMove(campaign, rooms, st, { x: 1, y: 0 });
    expect(r.rejected).toBeUndefined();
    expect(r.elapsedHours).toBeCloseTo(2 / 3, 5); // 1 mile ÷ 1.5 mph = 40 min
  });

  it('a Folding Boat works too; a dead bearer’s boat does not', () => {
    expect(partyBoatMph(party(pc(['folding_boat'])).characters)).toBe(1.5);
    expect(partyBoatMph(party(pc(['folding_boat'], true)).characters)).toBeUndefined();
    expect(partyBoatMph(undefined)).toBeUndefined();
    // Owning a Keelboat doesn't help — it can't follow the party overland.
    expect(partyBoatMph(party(pc(['keelboat'])).characters)).toBeUndefined();
  });

  it('land beyond the water is still walked at the party pace', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const r = resolveMarkerMove(campaign, rooms, party(pc(['rowboat'])), { x: 2, y: 0 });
    // 40 minutes on the lake + 20 minutes for a mile at 3 mph.
    expect(r.elapsedHours).toBeCloseTo(1, 5);
    expect(r.st.marker_pos).toEqual({ x: 2, y: 0 });
  });
});
