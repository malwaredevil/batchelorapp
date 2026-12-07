import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import YAML from "yaml";
import {
  inspectWorkflow,
  inspectActionFile,
} from "./check-workflow-security.js";

// Exercise the actual inline privileged-context resolver with a mocked GitHub
// API. PR data remains data; only one current same-repository bot PR qualifies.
const autoMergeSource = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../../.github/workflows/dependabot-auto-merge.yml",
  ),
  "utf8",
);
const autoMerge = YAML.parse(autoMergeSource);
const resolver = autoMerge.jobs["auto-merge"].steps.find(
  (step: { id?: string }) => step.id === "metadata",
).run as string;
const python = resolver.match(/python3 - <<'PY'\n([\s\S]+)\nPY\s*$/)?.[1];
assert.ok(python, "test the production context resolver, not a copy");
assert.deepEqual(autoMerge.on.workflow_run, {
  workflows: ["CI"],
  types: ["completed"],
});
assert.match(autoMerge.jobs["auto-merge"].if, /conclusion == 'success'/);
assert.match(
  autoMerge.jobs["auto-merge"].if,
  /workflow_run\.actor\.login == 'dependabot\[bot\]'/,
  "keep the prior bot-trigger-only boundary; hand-edited update PRs need manual review",
);
const metadata = autoMerge.jobs["auto-merge"].steps.find(
  (step: { id?: string }) => step.id === "metadata",
);
assert.equal(
  metadata.env.METADATA_REV,
  "25dd0e34f4fe68f24cc83900b1fe3fe149efef98",
);
assert.equal(
  metadata.env.METADATA_SHA256,
  "7cf88d82c817c921f8b6f95c1ba139ed0f7b7f822d789e11688013212be2c763",
);
assert.ok(!metadata.env.GITHUB_EVENT_PATH);
assert.equal(
  autoMerge.jobs["auto-merge"].steps.find(
    (step: { name?: string }) => step.name === "Decide and auto-merge",
  ).env.GHSA_IDS,
  "${{ steps.metadata.outputs.ghsa-id }}",
);
const workspaceSetup = YAML.parse(
  fs.readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../.github/actions/setup-workspace/action.yml",
    ),
    "utf8",
  ),
);
const workspaceNode = workspaceSetup.runs.steps.find(
  (step: { uses?: string }) => step.uses?.startsWith("actions/setup-node@"),
);
assert.equal(workspaceNode.with["package-manager-cache"], false);
assert.equal(
  workspaceNode.with.cache,
  undefined,
  "cache quota exhaustion must not block installs or skip any actual tests",
);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dependabot-context-"));
try {
  // Model an action consumer that reads its payload at startup. A resolver that
  // merely edits the runner-owned event for a later step cannot pass this test.
  const consumer = `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    assert.equal(event.pull_request.user.login, "dependabot[bot]");
    assert.ok(event.workflow_run);
    assert.equal(process.env["INPUT_SKIP-COMMIT-VERIFICATION"], "false");
    assert.equal(process.env["INPUT_SKIP-VERIFICATION"], "false");
    assert.ok(process.env["INPUT_GITHUB-TOKEN"]);
    assert.equal(process.env["INPUT_ALERT-LOOKUP"], "");
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "dependency-names=test-package\\n");
  `;
  const consumerPath = path.join(temp, "consumer.cjs");
  fs.writeFileSync(consumerPath, consumer);
  const consumerHash = createHash("sha256").update(consumer).digest("hex");
  const wrapper = `
import io, os, sys, urllib.request
from unittest.mock import patch
bundle = open(os.environ["MOCK_BUNDLE"], "rb").read()
with patch.object(urllib.request, "urlopen", return_value=io.BytesIO(bundle)):
    exec(sys.argv[1])
`;
  fs.writeFileSync(
    path.join(temp, "gh"),
    '#!/usr/bin/env python3\nimport os\nprint(os.environ["MOCK_PRS"])\n',
    { mode: 0o700 },
  );
  const repo = "example/household";
  const sha = "a".repeat(40);
  const pr = {
    number: 42,
    state: "open",
    draft: false,
    user: { login: "dependabot[bot]" },
    base: { ref: "main", repo: { full_name: repo } },
    head: { sha, repo: { full_name: repo } },
  };
  const cases: [string, object[], boolean, boolean?][] = [
    ["current bot PR", [pr], true],
    ["tampered bundle", [pr], false, true],
    ["no matching PRs", [], false],
    ["closed", [{ ...pr, state: "closed" }], false],
    ["draft", [{ ...pr, draft: true }], false],
    ["non-bot author", [{ ...pr, user: { login: "human" } }], false],
    ["wrong base", [{ ...pr, base: { ...pr.base, ref: "other" } }], false],
    [
      "foreign base",
      [{ ...pr, base: { ...pr.base, repo: { full_name: "other/repo" } } }],
      false,
    ],
    [
      "fork",
      [{ ...pr, head: { ...pr.head, repo: { full_name: "other/repo" } } }],
      false,
    ],
    ["deleted head", [{ ...pr, head: { ...pr.head, repo: null } }], false],
    [
      "stale SHA",
      [{ ...pr, head: { ...pr.head, sha: "b".repeat(40) } }],
      false,
    ],
    ["ambiguous", [pr, { ...pr, number: 43 }], false],
  ];
  for (const [label, prs, qualifies, tampered] of cases) {
    const event = path.join(temp, "event.json");
    const output = path.join(temp, "output");
    fs.writeFileSync(
      event,
      JSON.stringify({ workflow_run: { head_sha: sha } }),
    );
    fs.writeFileSync(output, "");
    const result: SpawnSyncReturns<string> = spawnSync(
      "python3",
      ["-c", wrapper, python],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${temp}:${process.env.PATH}`,
          GITHUB_EVENT_PATH: event,
          GITHUB_REPOSITORY: repo,
          RUNNER_TEMP: temp,
          GITHUB_OUTPUT: output,
          MOCK_PRS: JSON.stringify([[], prs]),
          MOCK_BUNDLE: consumerPath,
          METADATA_REV: metadata.env.METADATA_REV,
          METADATA_SHA256: tampered ? "0".repeat(64) : consumerHash,
          GH_TOKEN: "test-token",
        },
      },
    );
    assert.equal(result.status, tampered ? 1 : 0, `${label}: ${result.stderr}`);
    if (tampered) assert.match(result.stderr, /integrity check failed/);
    assert.equal(
      fs.readFileSync(output, "utf8").includes("number=42"),
      qualifies,
      label,
    );
    if (qualifies) {
      assert.ok(
        fs
          .readFileSync(output, "utf8")
          .includes("dependency-names=test-package"),
      );
    }
    assert.deepEqual(
      JSON.parse(fs.readFileSync(event, "utf8")),
      {
        workflow_run: { head_sha: sha },
      },
      "do not depend on mutating the runner-owned event between steps",
    );
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

const safe = `
name: Safe
on: pull_request
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - run: echo safe
`;

assert.deepEqual(inspectWorkflow(safe), []);

const floatingAction = safe.replace(
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/checkout@v7",
);
assert.match(
  inspectWorkflow(floatingAction).join("\n"),
  /full 40-character SHA/,
);

const missingTimeout = safe.replace("    timeout-minutes: 10\n", "");
assert.match(inspectWorkflow(missingTimeout).join("\n"), /timeout-minutes/);

const persistedToken = safe.replace(
  "persist-credentials: false",
  "persist-credentials: true",
);
assert.match(inspectWorkflow(persistedToken).join("\n"), /persist-credentials/);

const privilegedCheckout = safe.replace(
  "on: pull_request",
  "on: pull_request_target",
);
assert.match(
  inspectWorkflow(privilegedCheckout).join("\n"),
  /may not check out/,
);

const mappedPrivilegedCheckout = safe.replace(
  "on: pull_request",
  "on:\n  pull_request_target:",
);
assert.match(
  inspectWorkflow(mappedPrivilegedCheckout).join("\n"),
  /may not check out/,
);

const workflowRunCheckout = safe.replace(
  "on: pull_request",
  "on: workflow_run",
);
assert.match(
  inspectWorkflow(workflowRunCheckout).join("\n"),
  /workflow_run workflows may not check out/,
);
assert.match(
  inspectWorkflow(
    workflowRunCheckout.replace("- run: echo safe", "- run: pnpm install"),
  ).join("\n"),
  /workflow_run workflow may not fetch or execute/,
);

const inheritedSecrets = safe.replace(
  "    runs-on: ubuntu-latest",
  "    uses: owner/repo/.github/workflows/reusable.yml@3d3c42e5aac5ba805825da76410c181273ba90b1\n    secrets: inherit",
);
assert.match(inspectWorkflow(inheritedSecrets).join("\n"), /secrets: inherit/);

// --- composite action files ---
const safeAction = `
name: Setup workspace
runs:
  using: composite
  steps:
    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      with:
        persist-credentials: false
    - run: echo hi
      shell: bash
`;
assert.deepEqual(inspectActionFile(safeAction, "action.yml"), []);
assert.match(
  inspectActionFile(
    safeAction.replace(
      "persist-credentials: false",
      "persist-credentials: ${{ vars.CACHE }}",
    ),
    "action.yml",
  ).join("\n"),
  /repository vars are unavailable in composite actions/,
);

const floatingActionRef = safeAction.replace(
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/checkout@v7",
);
assert.match(
  inspectActionFile(floatingActionRef, "action.yml").join("\n"),
  /full 40-character SHA/,
);

const unpersistedAction = safeAction.replace(
  "persist-credentials: false",
  "persist-credentials: true",
);
assert.match(
  inspectActionFile(unpersistedAction, "action.yml").join("\n"),
  /persist-credentials/,
);

// A local composite-action reference (./...) is exempt from SHA pinning.
const localRefAction = safeAction.replace(
  "- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      with:\n        persist-credentials: false",
  "- uses: ./.github/actions/other-action",
);
assert.deepEqual(inspectActionFile(localRefAction, "action.yml"), []);

console.log("✓ workflow security checker tests passed");
