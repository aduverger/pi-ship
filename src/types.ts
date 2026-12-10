export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface ChangedFile {
  readonly path: string;
  readonly status: "modified" | "added" | "renamed" | "copied";
  readonly changedLines?: readonly LineRange[];
}

export interface TestExecution {
  command: string;
  status: "passed" | "skipped";
  summary?: string;
}

export interface TestCurationSummary {
  added: number;
  rewritten: number;
  consolidated: number;
  removed: number;
  behaviors: string[];
  remainingGaps: string[];
}

export interface RepositoryReport {
  repository: string;
  summary: string;
  commitMessage?: string;
  tests: TestExecution[];
  testCuration?: TestCurationSummary;
}

export interface ReviewFinding {
  id: string;
  repository: string;
  severity: "blocking" | "warning" | "nit";
  file: string;
  line?: number;
  title: string;
  evidence: string;
  impact: string;
  recommendation: string;
  confidence: "high" | "medium" | "low";
  relatedRepositories: string[];
}

export interface ReviewResult {
  verdict: "pass" | "findings";
  summary: string;
  findings: ReviewFinding[];
  residualRisks: string[];
  suggestedTests: string[];
}

export interface FindingDecision {
  findingId: string;
  action: "fix" | "accept" | "defer";
  rationale: string;
}

export interface PullRequestDraft {
  repository: string;
  title: string;
  body: string;
}

export interface PullRequestCheck {
  repository: string;
  name: string;
  state: string;
  bucket: string;
  workflow?: string;
  link?: string;
  description?: string;
}

export interface PullRequestComment {
  id: string;
  sourceId: string;
  repository: string;
  kind: "review-comment" | "review" | "issue-comment";
  author: string;
  authorAssociation?: string;
  body: string;
  createdAt: string;
  url?: string;
  path?: string;
  line?: number;
  inReplyToId?: string;
}

export interface PullRequestWatchBatch {
  cycle: number;
  observedAt: number;
  failedChecks: PullRequestCheck[];
  comments: PullRequestComment[];
  decisions?: FindingDecision[];
  timedOutRepositories?: string[];
  postedRetriggerComments?: string[];
}

export interface PullRequestRetriggerComment {
  repository: string;
  body: string;
}

export type ShipStage =
  | "preflight"
  | "rebasing"
  | "resolving-conflicts"
  | "simplifying"
  | "testing"
  | "reviewing"
  | "awaiting-decision"
  | "fixing"
  | "drafting"
  | "publishing"
  | "watching"
  | "awaiting-pr-decision"
  | "fixing-pr"
  | "complete"
  | "aborted";

export interface ShipRepositoryState {
  name: string;
  path: string;
  githubRepository: string;
  branch: string;
  baseBranch: string;
  baseRef: string;
  initialHead: string;
  head: string;
  baseSha: string;
  remoteBranchSha?: string;
  contextOnly: boolean;
  changed: boolean;
  simplifyScope: ChangedFile[];
  summary?: string;
  tests: TestExecution[];
  testCuration?: TestCurationSummary;
  reviewFixBase?: string;
  reviewFixPaths?: string[];
  reviewedHead?: string;
  baseShaAtReview?: string;
  pushed: boolean;
  pullRequestUrl?: string;
  handledCommentIds?: string[];
}

export interface StoredReview {
  round: number;
  completedAt: number;
  result: ReviewResult;
  decisions?: FindingDecision[];
}

export interface ShipRun {
  version: 1;
  id: string;
  root: string;
  stage: ShipStage;
  createdAt: number;
  updatedAt: number;
  auto?: boolean;
  watch?: boolean;
  reviewerModel?: string;
  intent?: string;
  repositories: ShipRepositoryState[];
  rebaseIndex: number;
  conflictRepository?: string;
  review?: StoredReview;
  reviewHistory?: StoredReview[];
  drafts?: PullRequestDraft[];
  prWatchCycle?: number;
  prWatch?: PullRequestWatchBatch;
  prWatchHistory?: PullRequestWatchBatch[];
  lastError?: string;
}

export interface ShipReportInput {
  action:
    | "conflict-resolved"
    | "simplification-complete"
    | "testing-complete"
    | "decision"
    | "fixes-complete"
    | "publish"
    | "pr-decision"
    | "pr-fixes-complete";
  intent?: string;
  repositories?: RepositoryReport[];
  decisions?: FindingDecision[];
  drafts?: PullRequestDraft[];
  retriggerComments?: PullRequestRetriggerComment[];
}

export interface ReviewerManifestRepository {
  name: string;
  path: string;
  baseRef: string;
  baseBranch: string;
  branch: string;
  changed: boolean;
  testCuration?: TestCurationSummary;
  reviewFixBase?: string;
  reviewFixPaths?: string[];
}

export interface ReviewerPriorDecision {
  round: number;
  findingId: string;
  repository: string;
  title: string;
  action: FindingDecision["action"];
  rationale: string;
}

export interface ReviewerManifest {
  root: string;
  intent: string;
  repositories: ReviewerManifestRepository[];
  priorDecisions?: ReviewerPriorDecision[];
}
