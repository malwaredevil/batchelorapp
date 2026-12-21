import { describe, expect, it } from "vitest";
import { STATEMENTS } from "./schema-statements";

const migration = STATEMENTS.find((statement) =>
  statement.includes("AS replacements(role, old_model, new_model)"),
);

describe("supporting model rollout SQL guardrails", () => {
  it("migrates only the approved supporting roles", () => {
    expect(migration).toBeDefined();
    const roles = [
      ...(migration ?? "").matchAll(/\('(\w+)', '[^']+', '[^']+'\)/g),
    ].map((match) => match[1]);
    expect(roles).toEqual([
      "fastVision",
      "smartVision",
      "advisor",
      "openAIBalanced",
      "openAIFast",
      "rerank",
    ]);
    expect(migration).toContain(
      "('openAIBalanced', 'gpt-5.6-terra', 'gpt-6.1-sol')",
    );
    expect(migration).toContain("('openAIFast', 'gpt-5.6-luna', 'gpt-6-luna')");
    expect(migration).toContain("WHERE extra_models->>role = old_model");
  });

  it("preserves custom fusion models and their order", () => {
    expect(migration).toContain(
      "jsonb_typeof(extra_models->'fusionModels') = 'array'",
    );
    expect(migration).toContain(
      `CASE WHEN model = '"anthropic/claude-opus-4.8"'::jsonb`,
    );
    expect(migration).toContain(
      `THEN '"anthropic/claude-opus-5.5"'::jsonb ELSE model END`,
    );
    expect(migration).toContain("ORDER BY ordinal");
  });

  it("guards later owner overrides and avoids repeated updates", () => {
    expect(migration).toContain(
      "WHERE id = 1 AND updated_at < TIMESTAMPTZ '2026-10-03T10:52:22Z'",
    );
    expect(migration).toContain(
      "config.extra_models IS DISTINCT FROM upgraded.models",
    );
    expect(migration).not.toContain("updated_at = NOW()");
    expect(migration).not.toMatch(
      /SET[\s\S]*\b(chat_model|subagent_model|features|thresholds|timeouts)\s*=/,
    );
  });
});

const refreshMigration = STATEMENTS.find((statement) =>
  statement.includes("AS model_refresh(role, old_model, new_model)"),
);

describe("December 2026 model refresh SQL guardrails", () => {
  it("replaces retired Gemini 2.5 Flash and outdated defaults while preserving updated_at", () => {
    expect(refreshMigration).toBeDefined();
    expect(refreshMigration).toContain(
      "WHEN chat_model = 'google/gemini-2.5-flash'",
    );
    expect(refreshMigration).toContain("THEN 'google/gemini-3.8-flash'");
    expect(refreshMigration).toContain(
      "('openAIReasoning', 'gpt-6.2-astra', 'gpt-6.3-astra')",
    );
    expect(refreshMigration).toContain(
      "('expertPanelAlt', 'openai/gpt-6-astra', 'openai/gpt-6.3-astra')",
    );
    expect(refreshMigration).toContain(
      "('restrictedTextModel', 'openai/gpt-5.1', 'openai/gpt-6.2-sol')",
    );
    expect(refreshMigration).toContain(
      "('fusionJudge', 'z-ai/glm-5.2', 'z-ai/glm-5.3')",
    );
    expect(refreshMigration).toContain(
      `CASE WHEN model = '"openai/gpt-5.1"'::jsonb`,
    );
    expect(refreshMigration).toContain(
      `THEN '"openai/gpt-6.2-sol"'::jsonb ELSE model END`,
    );
    expect(refreshMigration).toContain(
      "WHERE id = 1 AND updated_at < TIMESTAMPTZ '2026-12-22T00:00:00Z'",
    );
    expect(refreshMigration).not.toContain("updated_at = NOW()");
  });
});
