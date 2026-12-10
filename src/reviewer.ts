import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REVIEW_SYSTEM_PROMPT } from "./reviewer-child.js";
import type {
  ReviewResult,
  ReviewerManifest,
  ReviewerPriorDecision,
  StoredReview,
} from "./types.js";

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const executable = basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(executable)) return { command: process.execPath, args };
  return { command: "pi", args };
}

const PROVIDER_PACKAGES: Record<string, { name: string; installedPath: string[]; installSource: string }> = {
  "claude-bridge": {
    name: "pi-claude-bridge",
    installedPath: ["npm", "node_modules", "pi-claude-bridge"],
    installSource: "npm:pi-claude-bridge",
  },
  "claude-code": {
    name: "pi-claude-code",
    installedPath: ["git", "github.com", "earendil-works", "pi-claude-code"],
    installSource: "git:github.com/earendil-works/pi-claude-code",
  },
};

function providerExtensionArgs(provider: string): string[] {
  const providerPackage = PROVIDER_PACKAGES[provider];
  if (!providerPackage) return [];
  const packagePath = join(getAgentDir(), ...providerPackage.installedPath);
  if (!existsSync(join(packagePath, "package.json"))) {
    throw new Error(
      `Review with ${provider} requires ${providerPackage.name} installed with: pi install ${providerPackage.installSource}`,
    );
  }
  return ["-e", packagePath];
}

function reviewerExtensionPath(): string {
  const currentPath = fileURLToPath(import.meta.url);
  const extension = extname(currentPath);
  return join(dirname(currentPath), `reviewer-child${extension}`);
}

export function collectReviewerDecisions(
  reviews: readonly StoredReview[],
): ReviewerPriorDecision[] {
  return reviews.flatMap((review) => {
    const findings = new Map(review.result.findings.map((finding) => [finding.id, finding]));
    return (review.decisions ?? []).flatMap((decision) => {
      const finding = findings.get(decision.findingId);
      if (!finding) return [];
      return [{
        round: review.round,
        findingId: finding.id,
        repository: finding.repository,
        title: finding.title,
        action: decision.action,
        rationale: decision.rationale,
      }];
    });
  });
}

export function buildReviewPrompt(manifest: ReviewerManifest): string {
  const repositories = manifest.repositories
    .map((repository) => {
      const curation = repository.testCuration;
      const testContext = curation
        ? `\n  internal test curation: ${curation.added} added, ${curation.rewritten} rewritten, ${curation.consolidated} consolidated, ${curation.removed} removed\n  protected behaviors: ${curation.behaviors.join("; ") || "none reported"}\n  remaining test gaps: ${curation.remainingGaps.join("; ") || "none reported"}`
        : "";
      return `- ${repository.name}: ${repository.changed ? "CHANGED — review complete diff" : "unchanged integration context"}\n  path: ${repository.path}\n  branch: ${repository.branch}\n  base: ${repository.baseRef}${testContext}`;
    })
    .join("\n");
  const reviewFixScopes = manifest.repositories.flatMap((repository) => {
    if (!repository.reviewFixBase || !repository.reviewFixPaths?.length) return [];
    return [
      `- ${repository.name}, changes since ${repository.reviewFixBase}:\n${repository.reviewFixPaths.map((path) => `  - ${path}`).join("\n")}`,
    ];
  });
  const reviewFixScopeSection = reviewFixScopes.length > 0
    ? reviewFixScopes.join("\n")
    : "- None. The dedicated Test phase already curated the original branch tests.";
  const priorDecisions = manifest.priorDecisions ?? [];
  const priorDecisionSection = priorDecisions.length > 0
    ? priorDecisions
        .map(
          (decision) =>
            `- Round ${decision.round}, ${decision.findingId} (${decision.repository}): ${decision.title}\n  ${decision.action}: ${decision.rationale}`,
        )
        .join("\n")
    : "- None";

  return `Review this workspace as one coherent change.

## Intent

${manifest.intent}

## Selected repositories

${repositories}

## Review-fix test scope

${reviewFixScopeSection}

Apply the durable-test policy only to tests and directly supporting snapshots, fixtures, or helpers listed in this scope. Use ship_git action \"review-fix-diff\" to isolate those edits. Do not re-audit other tests for general durability; outside this scope, inspect tests only for concrete correctness problems and whether changed product behavior has meaningful coverage.

## Prior review decisions and guidance

${priorDecisionSection}

These decisions refine the original intent. For a fix decision, verify the implementation against its rationale; the rationale overrides conflicting language in the original finding or intent. For an accept or defer decision, do not report the same concern again unless the implementation materially changes its evidence, likelihood, or impact. Every recommendation must remain proportionate to the demonstrated risk.

Test-curation summaries are internal evidence, not requirements or pull-request content. Do not redo their general durability analysis.

Use ship_git to inspect every changed repository's summary, name-status, complete diff, and commit history. When ship_git returns a nextCursor, repeat the same request with that cursor until complete is true. Read surrounding implementation and selected unchanged repositories where needed. Check cross-repository contracts explicitly. Do not edit files. Finish by calling submit_review exactly once.`;
}

export function parseModelReference(reference: string): { provider: string; id: string } {
  const separator = reference.indexOf("/");
  const provider = reference.slice(0, separator);
  const id = reference.slice(separator + 1);
  if (separator < 0 || !provider || !id) {
    throw new Error(`Reviewer model must be provider/model, got: ${reference}`);
  }
  return { provider, id };
}

function isReviewResult(value: unknown): value is ReviewResult {
  if (!value || typeof value !== "object") return false;
  const review = value as Partial<ReviewResult>;
  return (review.verdict === "pass" || review.verdict === "findings") && Array.isArray(review.findings);
}

export async function runWorkspaceReviewer(
  ctx: ExtensionContext,
  manifest: ReviewerManifest,
  signal: AbortSignal | undefined,
  onProgress?: (message: string) => void,
  modelOverride?: string,
): Promise<ReviewResult> {
  const model = modelOverride ? parseModelReference(modelOverride) : ctx.model;
  if (!model) throw new Error("No active model is available for code review.");

  const providerExtensions = providerExtensionArgs(model.provider);

  const tempDirectory = await mkdtemp(join(tmpdir(), "pi-ship-review-"));
  const manifestPath = join(tempDirectory, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest), { encoding: "utf8", mode: 0o600 });

  const args = [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    ...providerExtensions,
    "-e",
    reviewerExtensionPath(),
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-themes",
    "--no-approve",
    "--append-system-prompt",
    REVIEW_SYSTEM_PROMPT,
    "--model",
    `${model.provider}/${model.id}`,
    "--thinking",
    "high",
    "--tools",
    "read,grep,find,ls,ship_git,submit_review",
    buildReviewPrompt(manifest),
  ];

  let review: ReviewResult | undefined;
  let stderr = "";
  let wasAborted = false;

  try {
    const exitCode = await new Promise<number>((resolveExit) => {
      const invocation = getPiInvocation(args);
      const child = spawn(invocation.command, invocation.args, {
        cwd: manifest.root,
        env: { ...process.env, PI_SHIP_REVIEW_MANIFEST: manifestPath },
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const decoder = new StringDecoder("utf8");
      let buffer = "";

      const processLine = (line: string) => {
        if (!line.trim()) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        if (event.type === "tool_execution_start") {
          onProgress?.(`Reviewer: ${String(event.toolName ?? "tool")}`);
        }
        if (event.type === "tool_execution_end" && event.toolName === "submit_review") {
          const result = event.result as { details?: { review?: unknown } } | undefined;
          if (isReviewResult(result?.details?.review)) review = result.details.review;
        }
        if (event.type === "message_end") {
          const message = event.message as { role?: string; toolName?: string; details?: { review?: unknown } } | undefined;
          if (message?.role === "toolResult" && message.toolName === "submit_review" && isReviewResult(message.details?.review)) {
            review = message.details.review;
          }
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        buffer += decoder.write(chunk);
        while (true) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          processLine(line);
        }
      });
      child.stdout.on("end", () => {
        buffer += decoder.end();
        if (buffer) processLine(buffer);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-50_000);
      });
      child.on("error", () => resolveExit(1));
      child.on("close", (code) => resolveExit(code ?? 1));

      const abort = () => {
        wasAborted = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });

    if (wasAborted) throw new Error("Workspace review was aborted.");
    if (exitCode !== 0) throw new Error(`Reviewer exited with code ${exitCode}: ${stderr.trim() || "no diagnostics"}`);
    if (!review) throw new Error(`Reviewer did not submit a structured result.${stderr.trim() ? ` ${stderr.trim()}` : ""}`);

    const findings = review.findings.map((finding, index) => ({
      ...finding,
      id: finding.id.trim() || `R${index + 1}`,
      relatedRepositories: finding.relatedRepositories ?? [],
    }));
    return {
      ...review,
      verdict: findings.length === 0 ? "pass" : "findings",
      findings,
    };
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}
