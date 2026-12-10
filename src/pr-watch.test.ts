import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "./git.js";
import {
  fetchPullRequestChecks,
  fetchPullRequestComments,
  parsePullRequestNumber,
  postPullRequestComment,
  waitForPullRequestSettlement,
} from "./pr-watch.js";
import type { ShipRepositoryState } from "./types.js";

function repo(overrides: Partial<ShipRepositoryState> = {}): ShipRepositoryState {
  return {
    name: "api",
    path: "/workspace/api",
    githubRepository: "example/api",
    branch: "feature",
    baseBranch: "main",
    baseRef: "refs/remotes/origin/main",
    initialHead: "aaa",
    head: "bbb",
    baseSha: "aaa",
    contextOnly: false,
    changed: true,
    simplifyScope: [],
    tests: [],
    pushed: true,
    pullRequestUrl: "https://github.com/example/api/pull/42",
    ...overrides,
  };
}

function ok(stdout: string): CommandResult {
  return { stdout, stderr: "", code: 0, killed: false };
}

describe("pr-watch", () => {
  it("parses PR numbers from GitHub URLs", () => {
    expect(parsePullRequestNumber("https://github.com/example/api/pull/42")).toBe(42);
    expect(parsePullRequestNumber("https://github.com/example/api/pull/123?w=1")).toBe(123);
    expect(() => parsePullRequestNumber("https://github.com/example/api/issues/5")).toThrow(
      "Could not parse pull request number",
    );
  });

  it("handles gh pr checks exit codes for pass, fail, pending, and no checks", async () => {
    const responses: CommandResult[] = [
      {
        stdout: JSON.stringify([{ name: "test", bucket: "pending", state: "IN_PROGRESS" }]),
        stderr: "",
        code: 8,
        killed: false,
      },
      {
        stdout: JSON.stringify([{ name: "test", bucket: "fail", state: "FAILURE", link: "https://github.com/example/api/actions/runs/9" }]),
        stderr: "",
        code: 1,
        killed: false,
      },
      {
        stdout: "",
        stderr: "no checks reported on the 'feature' branch",
        code: 1,
        killed: false,
      },
    ];
    const runCommand: CommandRunner = async () => responses.shift()!;

    expect(await fetchPullRequestChecks(runCommand, repo())).toEqual([
      { repository: "api", name: "test", bucket: "pending", state: "IN_PROGRESS" },
    ]);
    expect(await fetchPullRequestChecks(runCommand, repo())).toEqual([
      {
        repository: "api",
        name: "test",
        bucket: "fail",
        state: "FAILURE",
        link: "https://github.com/example/api/actions/runs/9",
      },
    ]);
    expect(await fetchPullRequestChecks(runCommand, repo())).toEqual([]);
  });

  it("combines paginated inline comments, non-empty reviews, and issue comments in chronological order", async () => {
    const runCommand: CommandRunner = async (_command, args) => {
      const endpoint = args.at(-1) ?? "";
      if (endpoint.endsWith("/pulls/42/comments")) {
        return ok(JSON.stringify([
          [
            {
              id: 10,
              user: { login: "alice" },
              body: "Handle empty input.",
              created_at: "2026-01-01T00:02:00Z",
              path: "src/app.ts",
              line: 14,
              html_url: "https://github.com/example/api/pull/42#discussion_r10",
            },
          ],
        ]));
      }
      if (endpoint.endsWith("/pulls/42/reviews")) {
        return ok(JSON.stringify([
          [
            { id: 20, user: { login: "alice" }, body: "   ", submitted_at: "2026-01-01T00:02:01Z" },
            { id: 21, user: { login: "claude[bot]" }, body: "Please verify error handling.", submitted_at: "2026-01-01T00:01:00Z" },
          ],
        ]));
      }
      if (endpoint.endsWith("/issues/42/comments")) {
        return ok(JSON.stringify([
          [
            { id: 30, user: { login: "bob" }, body: "Looks good aside from the null case.", created_at: "2026-01-01T00:03:00Z" },
          ],
        ]));
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    };

    const comments = await fetchPullRequestComments(runCommand, repo());
    expect(comments.map((comment) => ({ sourceId: comment.sourceId, author: comment.author, kind: comment.kind }))).toEqual([
      { sourceId: "review:21", author: "claude[bot]", kind: "review" },
      { sourceId: "review-comment:10", author: "alice", kind: "review-comment" },
      { sourceId: "issue-comment:30", author: "bob", kind: "issue-comment" },
    ]);
  });

  it("polls until checks settle and returns only unhandled new comments", async () => {
    let clock = 0;
    let checkPoll = 0;
    const runCommand: CommandRunner = async (_command, args) => {
      if (args[0] === "pr" && args[1] === "checks") {
        checkPoll += 1;
        if (checkPoll === 1) {
          return {
            stdout: JSON.stringify([{ name: "ci", bucket: "pending", state: "IN_PROGRESS" }]),
            stderr: "",
            code: 8,
            killed: false,
          };
        }
        return {
          stdout: JSON.stringify([
            { name: "ci", bucket: "fail", state: "FAILURE" },
            { name: "lint", bucket: "pass", state: "SUCCESS" },
          ]),
          stderr: "",
          code: 1,
          killed: false,
        };
      }
      if (args[0] === "api") {
        const endpoint = args.at(-1) ?? "";
        if (endpoint.endsWith("/pulls/42/comments")) {
          return ok(JSON.stringify([
            { id: 1, user: { login: "alice" }, body: "Old comment", created_at: "2026-01-01T00:00:00Z" },
            { id: 2, user: { login: "claude[bot]" }, body: "New bug", created_at: "2026-01-01T00:05:00Z", path: "src/a.ts", line: 3 },
          ]));
        }
        return ok("[]");
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    };

    const settlement = await waitForPullRequestSettlement(
      runCommand,
      [repo({ handledCommentIds: ["review-comment:1"] })],
      {
        pollIntervalMs: 100,
        noChecksGraceMs: 200,
        timeoutMs: 1_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );

    expect(checkPoll).toBe(2);
    expect(settlement.failedChecks).toHaveLength(1);
    expect(settlement.failedChecks[0]?.name).toBe("ci");
    expect(settlement.comments).toHaveLength(1);
    expect(settlement.comments[0]).toMatchObject({
      id: "C1",
      sourceId: "review-comment:2",
      author: "claude[bot]",
      body: "New bug",
    });
    expect(settlement.timedOutRepositories).toEqual([]);
  });

  it("settles repositories with no CI checks once the grace window elapses", async () => {
    let clock = 0;
    let checkPolls = 0;
    const runCommand: CommandRunner = async (_command, args) => {
      if (args[0] === "pr" && args[1] === "checks") {
        checkPolls += 1;
        return { stdout: "", stderr: "no checks reported on the 'feature' branch", code: 1, killed: false };
      }
      return ok("[]");
    };

    const settlement = await waitForPullRequestSettlement(
      runCommand,
      [repo()],
      {
        pollIntervalMs: 100,
        noChecksGraceMs: 200,
        timeoutMs: 1_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );

    expect(checkPolls).toBe(3);
    expect(clock).toBe(200);
    expect(settlement).toEqual({ failedChecks: [], comments: [], timedOutRepositories: [] });
  });

  it("reports timed-out repositories when checks remain pending past timeout", async () => {
    let clock = 0;
    const runCommand: CommandRunner = async (_command, args) => {
      if (args[0] === "pr" && args[1] === "checks") {
        return {
          stdout: JSON.stringify([{ name: "slow", bucket: "pending", state: "IN_PROGRESS" }]),
          stderr: "",
          code: 8,
          killed: false,
        };
      }
      return ok("[]");
    };

    const settlement = await waitForPullRequestSettlement(
      runCommand,
      [repo()],
      {
        pollIntervalMs: 100,
        timeoutMs: 250,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );

    expect(settlement.timedOutRepositories).toEqual(["api"]);
    expect(settlement.failedChecks).toEqual([]);
  });

  it("posts a re-trigger comment and returns its issue-comment source id", async () => {
    const calls: string[][] = [];
    const runCommand: CommandRunner = async (_command, args) => {
      calls.push(args);
      return ok("98765\n");
    };

    const id = await postPullRequestComment(runCommand, repo(), "@claude review");
    expect(id).toBe("issue-comment:98765");
    expect(calls[0]).toEqual([
      "api",
      "repos/example/api/issues/42/comments",
      "-X",
      "POST",
      "-f",
      "body=@claude review",
      "--jq",
      ".id",
    ]);
  });
});
