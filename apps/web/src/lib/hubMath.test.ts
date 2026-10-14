import { describe, expect, it } from "vitest";

import { HUB_TOP, easeOutQuart, itemAngle, normalizeDelta, spinTarget } from "./hubMath";

const mod360 = (value: number) => ((value % 360) + 360) % 360;

describe("hubMath", () => {
  it("places the first item at the top and spreads the rest evenly", () => {
    expect(itemAngle(0, 4)).toBe(HUB_TOP);
    expect(itemAngle(1, 4)).toBe(0);
    expect(itemAngle(2, 4)).toBe(90);
    expect(itemAngle(0, 0)).toBe(HUB_TOP);
  });

  it("normalizes deltas into (-180, 180]", () => {
    expect(normalizeDelta(190)).toBe(-170);
    expect(normalizeDelta(-190)).toBe(170);
    expect(normalizeDelta(180)).toBe(180);
    expect(normalizeDelta(-180)).toBe(180);
    expect(normalizeDelta(720)).toBe(0);
  });

  it("brings the chosen item to the top after at least the extra full turns", () => {
    for (const count of [3, 5, 8, 14]) {
      let rotation = 37;
      for (let index = 0; index < count; index += 1) {
        const target = spinTarget(rotation, itemAngle(index, count));
        expect(mod360(itemAngle(index, count) + target)).toBeCloseTo(mod360(HUB_TOP), 6);
        expect(Math.abs(target - rotation)).toBeGreaterThanOrEqual(720);
        expect(Math.abs(target - rotation)).toBeLessThanOrEqual(900);
        rotation = target;
      }
    }
  });

  it("eases from 0 to 1 and clamps outside the range", () => {
    expect(easeOutQuart(0)).toBe(0);
    expect(easeOutQuart(1)).toBe(1);
    expect(easeOutQuart(2)).toBe(1);
    expect(easeOutQuart(0.5)).toBeGreaterThan(0.9);
  });
});
