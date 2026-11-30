// SRD 5.2.1 Ammunition table — a bundle weighs its listed weight in all (20
// Arrows: 1 lb), so each piece weighs a share of it.

import { describe, expect, it } from 'vitest';
import { SRD_ITEMS } from '../../campaignData/srd/items.js';
import { isHeavilyEncumbered } from '../../services/gameEngine.js';
import { makeChar } from '../../test-fixtures.js';

const bundleLb = (id: string) => SRD_ITEMS[id].weight! * SRD_ITEMS[id].count!;

describe('ammunition weight', () => {
  it('each bundle weighs what the SRD lists', () => {
    expect(bundleLb('arrows')).toBeCloseTo(1);
    expect(bundleLb('crossbow_bolts')).toBeCloseTo(1.5);
    expect(bundleLb('sling_bullets')).toBeCloseTo(1.5);
    expect(bundleLb('blowgun_needles')).toBeCloseTo(1);
    expect(SRD_ITEMS.firearm_bullets.count).toBe(10);
    expect(bundleLb('firearm_bullets')).toBeCloseTo(2);
  });

  it('magic and slaying ammunition weigh the same per piece', () => {
    expect(SRD_ITEMS.arrows_plus_1.weight).toBe(SRD_ITEMS.arrows.weight);
    expect(SRD_ITEMS.arrows_of_dragon_slaying.weight).toBe(SRD_ITEMS.arrows.weight);
  });

  it('a big stack of arrows no longer weighs a character down', () => {
    // 200 arrows weigh 10 lb — far under a Str 3 character's 30 lb limit.
    const archer = makeChar({
      str: 3,
      inventory: [{ ...SRD_ITEMS.arrows, instance_id: 'a', count: 200 }],
    });
    expect(isHeavilyEncumbered(archer)).toBe(false);
    const laden = makeChar({
      str: 3,
      inventory: [{ ...SRD_ITEMS.arrows, instance_id: 'a', count: 1000 }],
    });
    expect(isHeavilyEncumbered(laden)).toBe(true); // 50 lb
  });
});
