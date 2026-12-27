import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("@workspace/db", () => ({ pool: { query } }));

import {
  assignGenerationRunTarget,
  buildAnalysisCandidates,
  startGenerationRun,
} from "./ai-provenance";

describe("buildAnalysisCandidates", () => {
  beforeEach(() => {
    query.mockReset();
  });

  it("turns each structured analysis field into a traceable candidate", () => {
    expect(
      buildAnalysisCandidates({
        name: "Blue Bowl",
        motifs: ["speckles"],
        maker: null,
      }),
    ).toEqual([
      {
        fieldPath: "name",
        value: "Blue Bowl",
        confidenceMethod: "vision_inference",
        authorityClass: "vision",
      },
      {
        fieldPath: "motifs",
        value: ["speckles"],
        confidenceMethod: "vision_inference",
        authorityClass: "vision",
      },
      {
        fieldPath: "maker",
        value: null,
        confidenceMethod: "vision_inference",
        authorityClass: "vision",
      },
    ]);
  });

  it("supports workflow-specific evidence metadata", () => {
    expect(
      buildAnalysisCandidates(
        { barcode: "123" },
        {
          authorityClass: "barcode",
          confidenceMethod: "exact_identifier_match",
        },
      )[0],
    ).toMatchObject({
      authorityClass: "barcode",
      confidenceMethod: "exact_identifier_match",
    });
  });

  it("atomically links pre-insert runs and candidates to the created item", async () => {
    query.mockResolvedValue({ rows: [] });

    await assignGenerationRunTarget(41, 73);

    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][0]).toContain("WITH updated_run AS");
    expect(query.mock.calls[0][0]).toContain("UPDATE ai_field_candidates");
    expect(query.mock.calls[0][1]).toEqual([41, 73]);
  });
});

describe("startGenerationRun artifact storage", () => {
  const sha = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const photo = (fill: string) =>
    `data:image/jpeg;base64,${fill.repeat(100_000)}`;

  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [{ id: 1 }] });
  });

  async function stored(inputArtifacts?: string[]): Promise<string> {
    await startGenerationRun({
      module: "ornaments",
      feature: "reanalyze-item",
      targetType: "ornament_item",
      provider: "openrouter",
      model: "test-model",
      inputArtifacts,
    });
    return query.mock.calls[0][1][11] as string;
  }

  it("stores a single digest and none of the content", async () => {
    const value = await stored([photo("A")]);
    expect(JSON.parse(value)).toEqual({ sha256: sha(photo("A")) });
    expect(value).not.toContain("data:");
  });

  it("stores one digest per artifact, in order", async () => {
    const artifacts = ["A", "B", "C", "D", "E", "F", "G"].map(photo);
    const value = await stored(artifacts);
    expect(JSON.parse(value)).toEqual({ sha256: artifacts.map(sha) });
    expect(value.length).toBeLessThan(1024);
  });

  it("keeps the empty array when there are no artifacts", async () => {
    expect(await stored()).toBe("[]");
  });
});
