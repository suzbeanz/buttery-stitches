import { describe, it, expect } from "vitest";
import { carryColorEdits } from "./carryEdits";
import type { ThreadColor } from "../../types/project";

describe("colour edits survive a re-trace (colour count change)", () => {
  const traced = new Map<string, { rgb: [number, number, number]; name?: string }>([
    ["a", { rgb: [30, 43, 85], name: "Navy" }],
    ["b", { rgb: [242, 195, 48], name: "Gold" }],
  ]);
  // The user recoloured Navy to red and skipped Gold.
  const prev: ThreadColor[] = [
    { id: "a", rgb: [192, 24, 42], name: "Navy" },
    { id: "b", rgb: [242, 195, 48], name: "Gold" },
  ];
  const kept = new Set(["a"]);

  it("hands each edit to the new colour nearest the original traced shade", () => {
    const next: ThreadColor[] = [
      { id: "x", rgb: [31, 44, 86], name: "Navy" },
      { id: "y", rgb: [240, 197, 52], name: "Gold" },
      { id: "z", rgb: [255, 255, 255], name: "White" }, // new slot: untouched
    ];
    const { colors, skipped } = carryColorEdits(next, prev, traced, kept);
    expect(colors[0].rgb).toEqual([192, 24, 42]); // recolour carried
    expect(skipped.has("y")).toBe(true); // skip carried
    expect(colors[2]).toEqual(next[2]);
    expect(skipped.has("z")).toBe(false);
  });

  it("is a no-op on the first trace", () => {
    const next: ThreadColor[] = [{ id: "x", rgb: [31, 44, 86] }];
    expect(carryColorEdits(next, [], new Map(), new Set()).colors).toBe(next);
  });
});
