import type { CommandRunner } from "./git.js";
import type {
  PullRequestCheck,
  PullRequestComment,
  PullRequestWatchBatch,
  ShipRepositoryState,
} from "./types.js";

export const MAX_PR_WATCH_CYCLES = 3;
export const DEFAULT_POLL_INTERVAL_MS = 25_000;
export const DEFAULT_POST_PUSH_DELAY_MS = 10_000;
export const DEFAULT_WATCH_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_NO_CHECKS_GRACE_MS = 75_000;

export interface PullRequestWatchOptions {
  pollIntervalMs?: number;
  initialDelayMs?: number;
  timeoutMs?: number;
  noChecksGraceMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface PullRequestSettlement {
  failedChecks: PullRequestCheck[];
  comments: PullRequestComment[];
  timedOutRepositories: string[];
}

interface RawCheck {
  name?: string;
  state?: string;
  bucket?: string;
  workflow?: string;
  link?: string;
  description?: string;
}

interface RawPullRequestReviewComment {
  id?: number;
  user?: { login?: string };
  author_association?: string;
  body?: string;
  created_at?: string;
  html_url?: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  in_reply_to_id?: number;
}

interface RawPullRequestReview {
  id?: number;
  user?: { login?: string };
  author_association?: string;
  body?: string;
  submitted_at?: string;
  html_url?: string;
}

interface RawIssueComment {
  id?: number;
  user?: { login?: string };
  author_association?: string;
  body?: string;
  created_at?: string;
  html_url?: string;
}

export function parsePullRequestNumber(url: string): number {
  const match = url.trim().match(/\/pull\/(\d+)(?:[/?#].*)?$/);
  if (!match?.[1]) throw new Error(`Could not parse pull request number from URL: ${url}`);
  return Number(match[1]);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Pull request watch was aborted."));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Pull request watch was aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function flattenPaginatedJson<T>(stdout: string): T[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  if (!Array.isArray(parsed)) return [];
  if (parsed.length > 0 && Array.isArray(parsed[0])) {
    return (parsed as T[][]).flat();
  }
  return parsed as T[];
}

export async function fetchPullRequestChecks(
  runCommand: CommandRunner,
  repository: ShipRepositoryState,
  signal?: AbortSignal,
): Promise<PullRequestCheck[]> {
  if (!repository.pullRequestUrl) throw new Error(`No PR URL for ${repository.name}.`);
  const result = await runCommand(
    "gh",
    [
      "pr",
      "checks",
      repository.pullRequestUrl,
      "--repo",
      repository.githubRepository,
      "--json",
      "bucket,name,state,link,workflow,description",
    ],
    { cwd: repository.path, timeout: 30_000, ...(signal ? { signal } : {}) },
  );
  if (signal?.aborted || result.killed) throw new Error("Pull request watch was aborted.");

  const stdout = result.stdout.trim();
  if (stdout.startsWith("[")) {
    const rawChecks = JSON.parse(stdout) as RawCheck[];
    return rawChecks.map((check) => ({
      repository: repository.name,
      name: check.name ?? "unnamed check",
      state: check.state ?? "UNKNOWN",
      bucket: (check.bucket ?? "pending").toLowerCase(),
      ...(check.workflow ? { workflow: check.workflow } : {}),
      ...(check.link ? { link: check.link } : {}),
      ...(check.description ? { description: check.description } : {}),
    }));
  }

  if (result.code !== 0 && /no checks reported/i.test(result.stderr)) {
    return [];
  }
  if (result.code !== 0) {
    throw new Error(
      `Could not read PR checks for ${repository.name}: ${result.stderr.trim() || `exit code ${result.code}`}`,
    );
  }
  return [];
}

async function fetchApiList<T>(
  runCommand: CommandRunner,
  repository: ShipRepositoryState,
  endpoint: string,
  signal?: AbortSignal,
): Promise<T[]> {
  const result = await runCommand(
    "gh",
    ["api", "--paginate", "--slurp", endpoint],
    { cwd: repository.path, timeout: 30_000, ...(signal ? { signal } : {}) },
  );
  if (signal?.aborted || result.killed) throw new Error("Pull request watch was aborted.");
  if (result.code !== 0) {
    throw new Error(
      `Could not read GitHub PR activity (${endpoint}) for ${repository.name}: ${result.stderr.trim() || `exit code ${result.code}`}`,
    );
  }
  return flattenPaginatedJson<T>(result.stdout);
}

export async function fetchPullRequestComments(
  runCommand: CommandRunner,
  repository: ShipRepositoryState,
  signal?: AbortSignal,
): Promise<Omit<PullRequestComment, "id">[]> {
  if (!repository.pullRequestUrl) throw new Error(`No PR URL for ${repository.name}.`);
  const prNumber = parsePullRequestNumber(repository.pullRequestUrl);
  const [reviewComments, reviews, issueComments] = await Promise.all([
    fetchApiList<RawPullRequestReviewComment>(
      runCommand,
      repository,
      `repos/${repository.githubRepository}/pulls/${prNumber}/comments`,
      signal,
    ),
    fetchApiList<RawPullRequestReview>(
      runCommand,
      repository,
      `repos/${repository.githubRepository}/pulls/${prNumber}/reviews`,
      signal,
    ),
    fetchApiList<RawIssueComment>(
      runCommand,
      repository,
      `repos/${repository.githubRepository}/issues/${prNumber}/comments`,
      signal,
    ),
  ]);

  const items: Omit<PullRequestComment, "id">[] = [];
  for (const comment of reviewComments) {
    const body = comment.body?.trim();
    if (!body || comment.id === undefined) continue;
    const line = comment.line ?? comment.original_line ?? undefined;
    items.push({
      sourceId: `review-comment:${comment.id}`,
      repository: repository.name,
      kind: "review-comment",
      author: comment.user?.login ?? "unknown",
      ...(comment.author_association ? { authorAssociation: comment.author_association } : {}),
      body,
      createdAt: comment.created_at ?? "",
      ...(comment.html_url ? { url: comment.html_url } : {}),
      ...(comment.path ? { path: comment.path } : {}),
      ...(line ? { line } : {}),
      ...(comment.in_reply_to_id ? { inReplyToId: `review-comment:${comment.in_reply_to_id}` } : {}),
    });
  }
  for (const review of reviews) {
    const body = review.body?.trim();
    if (!body || review.id === undefined) continue;
    items.push({
      sourceId: `review:${review.id}`,
      repository: repository.name,
      kind: "review",
      author: review.user?.login ?? "unknown",
      ...(review.author_association ? { authorAssociation: review.author_association } : {}),
      body,
      createdAt: review.submitted_at ?? "",
      ...(review.html_url ? { url: review.html_url } : {}),
    });
  }
  for (const comment of issueComments) {
    const body = comment.body?.trim();
    if (!body || comment.id === undefined) continue;
    items.push({
      sourceId: `issue-comment:${comment.id}`,
      repository: repository.name,
      kind: "issue-comment",
      author: comment.user?.login ?? "unknown",
      ...(comment.author_association ? { authorAssociation: comment.author_association } : {}),
      body,
      createdAt: comment.created_at ?? "",
      ...(comment.html_url ? { url: comment.html_url } : {}),
    });
  }

  items.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.sourceId.localeCompare(right.sourceId));
  return items;
}

export async function postPullRequestComment(
  runCommand: CommandRunner,
  repository: ShipRepositoryState,
  body: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!repository.pullRequestUrl) throw new Error(`No PR URL for ${repository.name}.`);
  const prNumber = parsePullRequestNumber(repository.pullRequestUrl);
  const result = await runCommand(
    "gh",
    [
      "api",
      `repos/${repository.githubRepository}/issues/${prNumber}/comments`,
      "-X",
      "POST",
      "-f",
      `body=${body}`,
      "--jq",
      ".id",
    ],
    { cwd: repository.path, timeout: 30_000, ...(signal ? { signal } : {}) },
  );
  if (result.code !== 0) {
    throw new Error(
      `Could not post PR comment for ${repository.name}: ${result.stderr.trim() || `exit code ${result.code}`}`,
    );
  }
  const id = result.stdout.trim();
  return /^\d+$/.test(id) ? `issue-comment:${id}` : undefined;
}

export async function waitForPullRequestSettlement(
  runCommand: CommandRunner,
  repositories: readonly ShipRepositoryState[],
  options: PullRequestWatchOptions = {},
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<PullRequestSettlement> {
  const watched = repositories.filter((repository) => Boolean(repository.pullRequestUrl));
  if (watched.length === 0) {
    return { failedChecks: [], comments: [], timedOutRepositories: [] };
  }

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? 0;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS;
  const noChecksGraceMs = options.noChecksGraceMs ?? DEFAULT_NO_CHECKS_GRACE_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  if (initialDelayMs > 0) {
    onProgress?.("Waiting for updated PR checks to register");
    await sleep(initialDelayMs, signal);
  }
  const startedAt = now();

  const checksByRepository = new Map<string, PullRequestCheck[]>();
  const settledRepositories = new Set<string>();
  const timedOutRepositories: string[] = [];

  while (settledRepositories.size < watched.length) {
    if (signal?.aborted) throw new Error("Pull request watch was aborted.");
    const elapsed = now() - startedAt;
    const progressParts: string[] = [];

    for (const repository of watched) {
      if (settledRepositories.has(repository.name)) continue;
      const checks = await fetchPullRequestChecks(runCommand, repository, signal);
      checksByRepository.set(repository.name, checks);

      const pendingCount = checks.filter((check) => check.bucket === "pending").length;
      const failedCount = checks.filter((check) => check.bucket === "fail" || check.bucket === "cancel").length;
      const passedCount = checks.filter((check) => check.bucket === "pass").length;

      if (checks.length > 0 && pendingCount === 0) {
        settledRepositories.add(repository.name);
      } else if (checks.length === 0 && elapsed >= noChecksGraceMs) {
        settledRepositories.add(repository.name);
      } else if (checks.length === 0) {
        progressParts.push(`${repository.name}: waiting for checks`);
      } else {
        const counts = [`${pendingCount} pending`, `${passedCount} passed`];
        if (failedCount > 0) counts.push(`${failedCount} failed`);
        progressParts.push(`${repository.name}: ${counts.join(", ")}`);
      }
    }

    if (settledRepositories.size >= watched.length) break;
    if (now() - startedAt >= timeoutMs) {
      for (const repository of watched) {
        if (!settledRepositories.has(repository.name)) timedOutRepositories.push(repository.name);
      }
      break;
    }

    if (progressParts.length > 0) {
      onProgress?.(`Watching PR checks (${progressParts.join("; ")})`);
    }
    await sleep(pollIntervalMs, signal);
  }

  const failedChecks: PullRequestCheck[] = [];
  const rawComments: Omit<PullRequestComment, "id">[] = [];
  for (const repository of watched) {
    const checks = checksByRepository.get(repository.name) ?? [];
    for (const check of checks) {
      if (check.bucket === "fail" || check.bucket === "cancel") {
        failedChecks.push(check);
      }
    }
    const handled = new Set(repository.handledCommentIds ?? []);
    const fetchedComments = await fetchPullRequestComments(runCommand, repository, signal);
    for (const comment of fetchedComments) {
      if (!handled.has(comment.sourceId)) rawComments.push(comment);
    }
  }

  const comments: PullRequestComment[] = rawComments.map((comment, index) => ({
    ...comment,
    id: `C${index + 1}`,
  }));

  return { failedChecks, comments, timedOutRepositories };
}

export function formatPullRequestWatchBatch(batch: PullRequestWatchBatch): string {
  const sections: string[] = [`## Pull request feedback — watch cycle ${batch.cycle}`];

  if (batch.failedChecks.length > 0) {
    const checkLines = batch.failedChecks.map((check) => {
      const workflow = check.workflow ? ` (${check.workflow})` : "";
      const link = check.link ? `\n  Link: ${check.link}` : "";
      const description = check.description ? `\n  Detail: ${check.description}` : "";
      return `- ${check.repository}: ${check.name}${workflow} — ${check.state}${description}${link}`;
    });
    sections.push(`### Failed CI checks\n\n${checkLines.join("\n")}`);
  }

  if (batch.timedOutRepositories && batch.timedOutRepositories.length > 0) {
    sections.push(
      `### Timed-out CI checks\n\nChecks did not finish before the watch timeout in: ${batch.timedOutRepositories.join(", ")}.`,
    );
  }

  if (batch.comments.length > 0) {
    const commentBlocks = batch.comments.map((comment) => {
      const location = comment.path
        ? `${comment.repository}/${comment.path}${comment.line ? `:${comment.line}` : ""}`
        : comment.repository;
      const author = comment.authorAssociation
        ? `${comment.author} (${comment.authorAssociation})`
        : comment.author;
      const meta = [
        `- Kind: ${comment.kind}`,
        `- Author: ${author}`,
        `- Location: ${location}`,
        ...(comment.url ? [`- URL: ${comment.url}`] : []),
      ].join("\n");
      return `### ${comment.id} — ${comment.repository} (${author})\n\n${meta}\n\n${comment.body}`;
    });
    sections.push(`### New PR comments\n\n${commentBlocks.join("\n\n")}`);
  }

  return sections.join("\n\n");
}
