/**
 * The reaction picker must stay fully on screen wherever the message sits.
 */
import { describe, it, expect } from "vitest";
import { placeReactionPicker } from "@workspace/messenger-ui";

const anchorAt = (top: number, left: number) => ({
  top,
  bottom: top + 24,
  left,
  right: left + 24,
});

describe("placeReactionPicker", () => {
  const viewports = [
    { width: 1024, height: 640 },
    { width: 360, height: 640 },
    { width: 800, height: 300 },
  ];

  it("never leaves the screen, for any anchor position", () => {
    for (const viewport of viewports) {
      for (let top = 0; top <= viewport.height - 24; top += 40) {
        for (const left of [0, viewport.width / 2, viewport.width - 24]) {
          for (const align of ["left", "right"] as const) {
            const p = placeReactionPicker(anchorAt(top, left), viewport, align);
            expect(p.top).toBeGreaterThanOrEqual(0);
            expect(p.left).toBeGreaterThanOrEqual(0);
            expect(p.top + p.height).toBeLessThanOrEqual(viewport.height);
            expect(p.left + p.width).toBeLessThanOrEqual(viewport.width);
          }
        }
      }
    }
  });

  it("opens above a low message and below a high one", () => {
    const viewport = viewports[0]!;
    const low = placeReactionPicker(anchorAt(560, 400), viewport, "left");
    expect(low.top + low.height).toBeLessThanOrEqual(560);
    const high = placeReactionPicker(anchorAt(60, 400), viewport, "left");
    expect(high.top).toBeGreaterThanOrEqual(84);
  });
});
