// SRD 5.2.1 Carrying Capacity (Rules Glossary) — Strength × 15 lb. for a Small or
// Medium creature, doubled per size above. Past it the load is being dragged
// (Speed at most 5 feet); past twice it, it can't be moved. No Encumbered tier
// and no encumbrance Disadvantage (that was a 2014 variant rule).

import { carryingCapacity, effectiveSpeed, isOverCapacity } from '../../services/gameEngine.js';
import { describe, expect, it } from 'vitest';
import { makeChar } from '../../test-fixtures.js';

const load = (lb: number) => [{ instance_id: 'l', id: 'crate', name: 'Crate', weight: lb }];
const pc = (lb: number, over: Parameters<typeof makeChar>[0] = {}) =>
  makeChar({ str: 10, speed: 30, inventory: load(lb) as never, ...over });

describe('carrying capacity', () => {
  it('is Strength × 15, doubled for each size larger', () => {
    expect(carryingCapacity(pc(0))).toBe(150);
    expect(carryingCapacity(pc(0, { species: 'halfling' }))).toBe(150); // Small = Medium
    expect(carryingCapacity(pc(0, { species: 'goliath' }))).toBe(300); // Powerful Build
    expect(carryingCapacity(pc(0, { conditions: ['enlarged'] }))).toBe(300);
    expect(carryingCapacity(pc(0, { species: 'goliath', conditions: ['large_form'] }))).toBe(600);
  });

  it('up to capacity, a load never slows you (no Encumbered tier)', () => {
    expect(effectiveSpeed(pc(51))).toBe(30); // the old 5 × STR tier
    expect(effectiveSpeed(pc(101))).toBe(30); // the old 10 × STR tier
    expect(effectiveSpeed(pc(150))).toBe(30);
    expect(isOverCapacity(pc(150))).toBe(false);
  });

  it('past capacity you drag it at 5 feet; past twice it you can’t move', () => {
    expect(isOverCapacity(pc(151))).toBe(true);
    expect(effectiveSpeed(pc(151))).toBe(5);
    expect(effectiveSpeed(pc(300))).toBe(5);
    expect(effectiveSpeed(pc(301))).toBe(0);
  });

  it('Boots of Striding and Springing ignore the weight', () => {
    const booted = pc(250, { worn_traits: { speedFloor: 30 } } as never);
    expect(effectiveSpeed(booted)).toBe(30);
  });
});
