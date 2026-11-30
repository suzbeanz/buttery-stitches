import { describe, it, expect } from "vitest";
import { nameForRgb, namePalette, isAutoName, recolorThread } from "./colorname";

describe("nameForRgb", () => {
  it("names everyday thread colors sensibly", () => {
    expect(nameForRgb([230, 45, 52])).toBe("Red");
    expect(nameForRgb([228, 167, 55])).toBe("Gold");
    expect(nameForRgb([60, 150, 70])).toBe("Green");
    expect(nameForRgb([31, 75, 32])).toBe("Dark Green");
    expect(nameForRgb([191, 226, 252])).toBe("Light Blue");
    expect(nameForRgb([5, 2, 2])).toBe("Black");
    expect(nameForRgb([250, 250, 251])).toBe("White");
    expect(nameForRgb([66, 133, 244])).toBe("Blue");
  });

  it("de-duplicates repeats with a counter", () => {
    expect(namePalette([[230, 45, 52], [220, 40, 45], [60, 150, 70]])).toEqual([
      "Red",
      "Red 2",
      "Green",
    ]);
  });
});

describe("recolorThread — a recoloured thread is renamed for its new colour", () => {
  const tan: [number, number, number] = [210, 180, 140];
  const pink: [number, number, number] = [244, 143, 177];
  const tanName = nameForRgb(tan);
  const colors = [
    { id: "a", rgb: tan, name: tanName },
    { id: "b", rgb: [205, 175, 135] as [number, number, number], name: `${tanName} 2` },
    { id: "c", rgb: [30, 30, 30] as [number, number, number], name: "Outline ink" },
  ];
  const objects = [
    { id: "o1", colorId: "b", name: `${tanName} 2 fill` },
    { id: "o2", colorId: "b", name: `${tanName} fill 2` }, // live-paint form
    { id: "o3", colorId: "a", name: `${tanName} fill` },
  ];
  it("renames an auto-named thread and its objects (the blush stops being 'Tan 2')", () => {
    const r = recolorThread(colors, objects, "b", pink);
    const pinkName = nameForRgb(pink);
    expect(pinkName).not.toBe(tanName);
    expect(r.colors.find((c) => c.id === "b")!.name).toBe(pinkName);
    expect(r.colors.find((c) => c.id === "b")!.rgb).toEqual(pink);
    expect(r.objects.find((o) => o.id === "o1")!.name).toBe(`${pinkName} fill`);
    expect(r.objects.find((o) => o.id === "o2")!.name).toBe(`${pinkName} fill 2`);
    expect(r.objects.find((o) => o.id === "o3")!.name).toBe(`${tanName} fill`); // other thread untouched
  });
  it("keeps a name the user typed", () => {
    const r = recolorThread(colors, objects, "c", pink);
    expect(r.colors.find((c) => c.id === "c")!.name).toBe("Outline ink");
    expect(isAutoName("Outline ink", [30, 30, 30])).toBe(false);
  });
  it("de-duplicates against the other threads", () => {
    const r = recolorThread(colors, objects, "b", tan);
    expect(r.colors.find((c) => c.id === "b")!.name).toBe(`${tanName} 2`);
  });
});
