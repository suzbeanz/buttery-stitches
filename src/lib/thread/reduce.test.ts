import { describe, it, expect } from "vitest";
import { mergeSimilarColors } from "./reduce";
import { createEmptyProject } from "../project";
import type { Project } from "../../types/project";

const sq = (x: number) => [[{ x, y: 0 }, { x: x + 10, y: 0 }, { x: x + 10, y: 10 }, { x, y: 10 }]];

describe("merging near-duplicate threads renames the merged objects", () => {
  it("objects of a merged-away 'Tan 4' stop being called 'Tan 4 fill'", () => {
    const project: Project = {
      ...createEmptyProject(),
      colors: [
        { id: "t1", rgb: [210, 180, 140], name: "Tan" },
        { id: "t4", rgb: [212, 181, 141], name: "Tan 4" },
        { id: "k", rgb: [20, 20, 20], name: "Black" },
      ],
      objects: [
        { id: "a", name: "Tan fill", type: "fill", colorId: "t1", paths: sq(0), params: {}, visible: true },
        { id: "b", name: "Tan 4 fill", type: "fill", colorId: "t4", paths: sq(20), params: {}, visible: true },
        { id: "c", name: "Black outline", type: "fill", colorId: "k", paths: sq(40), params: {}, visible: true },
      ],
    };
    const out = mergeSimilarColors(project, 10);
    expect(out.colors.map((c) => c.name)).not.toContain("Tan 4");
    const b = out.objects.find((o) => o.id === "b")!;
    const thread = out.colors.find((c) => c.id === b.colorId)!;
    expect(b.name).toBe(`${thread.name} fill`);
    expect(out.objects.find((o) => o.id === "c")!.name).toBe("Black outline");
  });
});
