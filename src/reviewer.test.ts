import { ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReviewPrompt, collectReviewerDecisions, runWorkspaceReviewer } from "./reviewer.js";
import { REVIEW_SYSTEM_PROMPT } from "./reviewer-child.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));
import type { ReviewerManifest, StoredReview } from "./types.js";

const review: StoredReview = {
  round: 1,
  completedAt: 1,
  result: {
    verdict: "findings",
    summary: "Review",
    findings: [
      {
        id: "ACCEPTED",
        repository: "api",
        severity: "warning",
        file: "api.ts",
        title: "Accepted tradeoff",
        evidence: "Evidence",
        impact: "Impact",
        recommendation: "Recommendation",
        confidence: "high",
        relatedRepositories: [],
      },
      {
        id: "DEFERRED",
        repository: "frontend",
        severity: "warning",
        file: "frontend.ts",
        title: "Deferred work",
        evidence: "Evidence",
        impact: "Impact",
        recommendation: "Recommendation",
        confidence: "high",
        relatedRepositories: [],
      },
      {
        id: "FIXED",
        repository: "api",
        severity: "blocking",
        file: "api.ts",
        title: "Fixed bug",
        evidence: "Evidence",
        impact: "Impact",
        recommendation: "Recommendation",
        confidence: "high",
        relatedRepositories: [],
      },
    ],
    residualRisks: [],
    suggestedTests: [],
  },
  decisions: [
    { findingId: "ACCEPTED", action: "accept", rationale: "Proportionate tradeoff" },
    { findingId: "DEFERRED", action: "defer", rationale: "Follow-up work" },
    { findingId: "FIXED", action: "fix", rationale: "Fix now" },
  ],
};

describe("reviewer provider loading", () => {
  let agentDir: string;

  beforeEach(async () => {
    agentDir = await mkdtemp(join(tmpdir(), "pi-ship-provider-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation(() => {
      const child = Object.assign(new ChildProcess(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      queueMicrotask(() => {
        child.stdout.end(`${JSON.stringify({
          type: "tool_execution_end",
          toolName: "submit_review",
          result: { details: { review: review.result } },
        })}\n`);
        child.emit("close", 0);
      });
      return child;
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(agentDir, { recursive: true, force: true });
  });

  it.each([
    ["claude-bridge", ["npm", "node_modules", "pi-claude-bridge"]],
    ["claude-code", ["git", "github.com", "earendil-works", "pi-claude-code"]],
    ["openai", undefined],
  ])("loads only the needed extensions for %s", async (provider, packageSegments) => {
    const providerPath = packageSegments && join(agentDir, ...packageSegments);
    if (providerPath) {
      await mkdir(providerPath, { recursive: true });
      await writeFile(join(providerPath, "package.json"), "{}");
    }
    const ctx = { model: { provider, id: "review-model" } } as ExtensionContext;

    const result = await runWorkspaceReviewer(ctx, { root: agentDir, intent: "Review", repositories: [] }, undefined);

    expect(result.summary).toBe(review.result.summary);
    const args = vi.mocked(spawn).mock.calls[0]![1] as string[];
    expect(args).toContain("--no-extensions");
    expect(args).toContain("--no-mcp");
    const extensions = args.flatMap((arg, index) => arg === "-e" ? [args[index + 1]!] : []);
    expect(extensions).toHaveLength(providerPath ? 2 : 1);
    expect(extensions.some((path) => /reviewer-child\.(ts|js)$/.test(path))).toBe(true);
    if (providerPath) expect(extensions).toContain(providerPath);
    expect(args).toContain("--append-system-prompt");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(REVIEW_SYSTEM_PROMPT);
    expect(args[args.indexOf("--model") + 1]).toBe(`${provider}/review-model`);
    expect(args[args.indexOf("--tools") + 1]!.split(",").sort())
      .toEqual(["find", "grep", "ls", "read", "ship_git", "submit_review"]);
  });

  it("launches the override model and its provider package instead of the session model", async () => {
    const providerPath = join(agentDir, "npm", "node_modules", "pi-claude-bridge");
    await mkdir(providerPath, { recursive: true });
    await writeFile(join(providerPath, "package.json"), "{}");
    const ctx = { model: { provider: "openai", id: "session-model" } } as ExtensionContext;

    await runWorkspaceReviewer(
      ctx, { root: agentDir, intent: "Review", repositories: [] }, undefined, undefined, "claude-bridge/opus",
    );

    const args = vi.mocked(spawn).mock.calls[0]![1] as string[];
    expect(args[args.indexOf("--model") + 1]).toBe("claude-bridge/opus");
    expect(args).toContain(providerPath);
  });

  it.each([
    ["claude-bridge", "pi install npm:pi-claude-bridge"],
    ["claude-code", "pi install git:github.com/earendil-works/pi-claude-code"],
  ])("explains how to install a missing %s package without launching a different model", async (provider, hint) => {
    const ctx = { model: { provider, id: "review-model" } } as ExtensionContext;

    await expect(runWorkspaceReviewer(ctx, { root: agentDir, intent: "Review", repositories: [] }, undefined))
      .rejects.toThrow(hint);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("reviewer context", () => {
  it("passes every user decision and rationale", () => {
    expect(collectReviewerDecisions([review])).toEqual([
      {
        round: 1,
        findingId: "ACCEPTED",
        repository: "api",
        title: "Accepted tradeoff",
        action: "accept",
        rationale: "Proportionate tradeoff",
      },
      {
        round: 1,
        findingId: "DEFERRED",
        repository: "frontend",
        title: "Deferred work",
        action: "defer",
        rationale: "Follow-up work",
      },
      {
        round: 1,
        findingId: "FIXED",
        repository: "api",
        title: "Fixed bug",
        action: "fix",
        rationale: "Fix now",
      },
    ]);
  });

  it("includes prior decisions, curation evidence, and review-fix scope", () => {
    const manifest: ReviewerManifest = {
      root: "/workspace",
      intent: "Ship the feature",
      repositories: [
        {
          name: "api",
          path: "/workspace/api",
          baseRef: "refs/remotes/origin/main",
          baseBranch: "main",
          branch: "feature",
          changed: true,
          testCuration: {
            added: 1,
            rewritten: 2,
            consolidated: 0,
            removed: 3,
            behaviors: ["API compatibility"],
            remainingGaps: ["External service integration"],
          },
          reviewFixBase: "abc123",
          reviewFixPaths: ["src/api.test.ts", "test/fixture.json"],
        },
      ],
      priorDecisions: collectReviewerDecisions([review]),
    };
    const prompt = buildReviewPrompt(manifest);

    expect(prompt).toContain("Accepted tradeoff");
    expect(prompt).toContain("Deferred work");
    expect(prompt).toContain("Fixed bug");
    expect(prompt).toContain("API compatibility");
    expect(prompt).toContain("abc123");
    expect(prompt).toContain("src/api.test.ts");
  });
});
