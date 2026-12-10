import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { CommitMessage, SeriesCommit } from "./store.ts";

/** The reviewed commit, and the series it belongs to. */
export interface ReviewSeries {
  repoName: string;
  /** The revision the review was opened with, exactly as Hunk titled it. */
  ref: string;
  commits: SeriesCommit[];
  /**
   * Index of the reviewed commit in `commits`, or null when the review shows
   * the whole series at once: `hunk show` given a range rather than a commit.
   */
  position: number | null;
  /**
   * The range given to `hunk show` that this series came from, while the review
   * is that range or a commit stepped to inside it; absent otherwise.
   */
  range?: string;
}

/** Which commits to gather: a range to prefer, and a ceiling on the rest. */
export interface SeriesOptions {
  range: string | null;
  limit: number;
}

/** One git or jj invocation: trimmed stdout, or null for any failure. */
export type GitRunner = (args: readonly string[]) => string | null;

/**
 * The two programs a review's revision can be read with.
 *
 * Hunk reads the revision with Jujutsu in a Jujutsu repository, Git included
 * when it is colocated, so the extension has to read it the same way: `@-` and
 * `trunk()..@` mean nothing to Git, and Git's `A~..B` is a valid revset that
 * selects nothing. Commits themselves are always read with Git, which a
 * colocated repository shares with Jujutsu commit for commit.
 */
export interface Repo {
  git: GitRunner;
  jj: GitRunner;
}

/** Commits with no configured range: the N ending at the reviewed commit. */
export const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
/** Rows the message pane starts with, and the range a reviewer may ask for. */
export const DEFAULT_MESSAGE_ROWS = 8;
const MIN_MESSAGE_ROWS = 3;
const MAX_MESSAGE_ROWS = 60;
const GIT_TIMEOUT_MS = 2_000;
/** The most commits a range given to `hunk show` can put in the series. */
const MAX_RANGE = MAX_LIMIT;
/**
 * The series a reviewer means when they configure nothing.
 *
 * `@{upstream}` is the tracking branch of the checked-out branch, so this is
 * the work added since the last push. The right end is `HEAD` and not the
 * reviewed commit: stepping back into that work has to keep the commits above
 * it, or `n` would have nowhere left to go.
 */
const UNPUSHED_RANGE = "@{upstream}..HEAD";

/**
 * Run git in one working directory.
 *
 * Both streams are captured rather than inherited: the renderer owns the
 * terminal, so a single line of git progress on stderr would corrupt the frame.
 */
export function gitRunner(cwd: string): GitRunner {
  return commandRunner("git", [], cwd);
}

/**
 * Run jj in one working directory, without touching its working copy.
 *
 * Hunk has already snapshotted the working copy to load the review, and a
 * second snapshot from here would race it for the lock and could record an
 * operation the reviewer never asked for.
 */
export function jjRunner(cwd: string): GitRunner {
  return commandRunner("jj", ["--ignore-working-copy", "--no-pager", "--color", "never"], cwd);
}

function commandRunner(program: string, leading: readonly string[], cwd: string): GitRunner {
  return (args) => {
    try {
      return execFileSync(program, [...leading, ...args], {
        cwd,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 8 * 1024 * 1024,
      }).trim();
    } catch {
      return null;
    }
  };
}

/** Read one commit, or null when the rev names nothing. */
function readCommit(git: GitRunner, rev: string): SeriesCommit | null {
  const line = git(["log", "-1", "--no-patch", "--format=%H%x00%h%x00%s", rev, "--"]);
  if (line === null) {
    return null;
  }

  const [sha, abbrev, subject] = line.split("\0");
  if (sha === undefined || abbrev === undefined || subject === undefined) {
    return null;
  }

  return { sha, abbrev, subject };
}

/**
 * Read one commit's message, or null when the rev names nothing.
 *
 * Only ever asked for the reviewed commit: the pane shows one message, and a
 * body per commit would cost a git call per row for text nothing renders.
 */
export function readMessage(git: GitRunner, rev: string): CommitMessage | null {
  const text = git([
    "log",
    "-1",
    "--no-patch",
    "--date=short",
    "--format=%an%x00%ad%x00%b",
    rev,
    "--",
  ]);
  if (text === null) {
    return null;
  }

  const [author, date, body] = text.split("\0");
  if (author === undefined || date === undefined) {
    return null;
  }

  return { author, date, body: (body ?? "").trim() };
}

/** Read every commit a revision list names, oldest first. */
function readCommits(git: GitRunner, shas: string): SeriesCommit[] {
  return shas === ""
    ? []
    : shas.split("\n").flatMap((sha) => {
        const commit = readCommit(git, sha);
        return commit === null ? [] : [commit];
      });
}

/**
 * A range from configuration, or null when there is none to trust.
 *
 * Repository config can set `[extension.hunk-commit-log]`, so this string is
 * untrusted input that ends up in a git argument list. No shell is involved,
 * which leaves one way to misread it: a leading dash would make git treat the
 * value as an option rather than a range.
 */
export function configuredRange(config: unknown): string | null {
  const value = (config as { range?: unknown } | undefined)?.range;
  if (typeof value !== "string") {
    return null;
  }

  const range = value.trim();
  return range === "" || range.startsWith("-") ? null : range;
}

/**
 * The rows the message pane starts with.
 *
 * Hunk keeps a dragged pane size in session state and forgets it on quit, so a
 * reviewer whose commits carry long bodies would drag the pane taller at every
 * launch. The default stays small: a one-line commit should not cost the diff
 * eight rows.
 */
export function configuredMessageRows(config: unknown): number {
  const value = (config as { messageRows?: unknown } | undefined)?.messageRows;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MESSAGE_ROWS;
  }

  return Math.min(Math.max(Math.trunc(value), MIN_MESSAGE_ROWS), MAX_MESSAGE_ROWS);
}

/** A commit count from configuration, clamped to something a sidebar can hold. */
export function configuredLimit(config: unknown): number {
  const value = (config as { limit?: unknown } | undefined)?.limit;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_LIMIT;
  }

  return Math.min(Math.max(Math.trunc(value), 1), MAX_LIMIT);
}

/**
 * The series the reviewed commit belongs to, oldest first.
 *
 * A configured range is honoured, or abandoned when it does not contain the
 * reviewed commit: that is the reviewer looking outside the branch they
 * configured, not an error. With nothing configured the series is the commits
 * not yet pushed. Either way, a series that does not hold what is on screen
 * gives way to the `limit` commits leading up to it.
 */
function buildSeries(
  git: GitRunner,
  head: SeriesCommit,
  options: SeriesOptions,
  log: (message: string) => void,
): SeriesCommit[] {
  if (options.range !== null) {
    const configured = readCommits(git, git(["rev-list", "--reverse", options.range, "--"]) ?? "");
    if (configured.some((commit) => commit.sha === head.sha)) {
      return configured;
    }
    log(
      `range "${options.range}" does not contain ${head.abbrev}; ` +
        `using the ${options.limit} commits before it`,
    );
  } else {
    // Silent when it finds nothing: git exits non-zero on a detached HEAD or a
    // branch with no upstream, which reads here as the empty list a branch in
    // sync returns, and neither is a reviewer's wish going unmet.
    const unpushed = readCommits(
      git,
      git(["rev-list", "--reverse", "-n", String(options.limit), UNPUSHED_RANGE, "--"]) ?? "",
    );
    if (unpushed.some((commit) => commit.sha === head.sha)) {
      return unpushed;
    }
  }

  const recent = git(["rev-list", "-n", String(options.limit), head.sha, "--"]);
  const commits = readCommits(git, (recent ?? "").split("\n").reverse().join("\n"));
  return commits.length === 0 ? [head] : commits;
}

/** Where Hunk reads revisions in this checkout, and the name it titles reviews with. */
interface Backend {
  kind: "git" | "jj";
  repoName: string;
}

/**
 * The backend Hunk picked for this checkout, as far as the extension can tell.
 *
 * Hunk takes the repository whose root is nearest the working directory and,
 * on a tie, tries Jujutsu before Git, so a colocated repository is reviewed
 * through jj. The longer of two roots that both contain the working directory
 * is the nearer one. Git has to be there either way, because commits are read
 * with it: a Jujutsu repository without a Git backend is left alone.
 */
function detectBackend(repo: Repo): Backend | null {
  const gitRoot = repo.git(["rev-parse", "--show-toplevel"]);
  if (gitRoot === null) {
    return null;
  }

  const jjRoot = repo.jj(["root"]);
  return jjRoot !== null && jjRoot.length >= gitRoot.length
    ? { kind: "jj", repoName: basename(jjRoot) }
    : { kind: "git", repoName: basename(gitRoot) };
}

/**
 * Every commit a review's revision names, oldest first, or null when it names
 * none that can be read.
 *
 * Through jj the answer is whatever the revset holds: one commit for `@-`,
 * eighteen for `x-..y`. Through Git a revision is one commit unless it is
 * written as a range, because `git rev-list HEAD` is all of history rather
 * than one commit. A revset jj rejects outright is read with Git instead,
 * which is what Hunk did with it if its configuration says `vcs = "git"`.
 */
function resolveRevision(
  repo: Repo,
  backend: Backend,
  ref: string,
  log: (message: string) => void,
): string[] | null {
  if (backend.kind === "jj") {
    // `--revisions=` rather than `-r <ref>`, so that a revset beginning with a
    // dash is read as the value it is and not as another flag.
    const listed = repo.jj([
      "log",
      "--no-graph",
      "--reversed",
      "--limit",
      String(MAX_RANGE + 1),
      `--revisions=${ref}`,
      "--template",
      'commit_id ++ "\\n"',
    ]);
    if (listed !== null) {
      return capRange(listed === "" ? [] : listed.split("\n"), ref, log);
    }
  }

  if (ref.startsWith("-")) {
    return null;
  }

  if (!ref.includes("..")) {
    const commit = readCommit(repo.git, ref);
    return commit === null ? null : [commit.sha];
  }

  const listed = repo.git(["rev-list", "--reverse", "-n", String(MAX_RANGE + 1), ref, "--"]);
  return listed === null ? null : capRange(listed === "" ? [] : listed.split("\n"), ref, log);
}

/**
 * The newest `MAX_RANGE` of a range's commits, saying so when there were more.
 *
 * One more than the ceiling is asked for, so that a range exactly at it is not
 * reported as cut short.
 */
function capRange(shas: string[], ref: string, log: (message: string) => void): string[] {
  if (shas.length <= MAX_RANGE) {
    return shas;
  }

  log(`"${ref}" holds more than ${MAX_RANGE} commits; the series keeps the newest ${MAX_RANGE}`);
  return shas.slice(-MAX_RANGE);
}

/**
 * The series behind one review title, or null when there is none to show.
 *
 * Hunk's git and jj backends title a `show` review `<repo-name> show <rev>`
 * with the revision exactly as it was given, and title a working-tree, stash,
 * or patch review something else, so the title is what says whether a commit
 * series is even the right frame for what is on screen. Nothing in the
 * extension API reports the reviewed revision directly.
 *
 * A revision that names one commit is that commit in its series. One that
 * names several is the series itself, with no commit in it under review:
 * Hunk shows their changes together, and stepping moves into them.
 *
 * `anchorRange` is the range the series on screen came from, if it came from
 * one: a commit stepped to inside it keeps it, so the whole range can be
 * reopened from there.
 */
export function resolveSeries(
  title: string,
  repo: Repo,
  options: SeriesOptions,
  log: (message: string) => void,
  anchor: readonly SeriesCommit[] = [],
  anchorRange?: string,
): ReviewSeries | null {
  const backend = detectBackend(repo);
  if (backend === null) {
    return null;
  }

  const { repoName } = backend;
  const prefix = `${repoName} show `;
  if (!title.startsWith(prefix)) {
    return null;
  }

  const ref = title.slice(prefix.length);
  const shas = resolveRevision(repo, backend, ref, log);
  if (shas === null) {
    log(`cannot read a commit for ref "${ref}"`);
    return null;
  }
  if (shas.length === 0) {
    log(`"${ref}" names no commits`);
    return null;
  }

  if (shas.length > 1) {
    return {
      repoName,
      ref,
      commits: readCommits(repo.git, shas.join("\n")),
      position: null,
      range: ref,
    };
  }

  const head = readCommit(repo.git, shas[0]!);
  if (head === null) {
    log(`cannot read a commit for ref "${ref}"`);
    return null;
  }

  // A step within the series on screen keeps that series. Rebuilding it from
  // the commit just loaded would re-anchor it on every step, so walking back
  // through a branch would report 20/20 at each stop and the rows above the
  // reviewed commit would change under the reviewer.
  const held = anchor.findIndex((commit) => commit.sha === head.sha);
  if (held >= 0) {
    return {
      repoName,
      ref,
      commits: [...anchor],
      position: held,
      ...(anchorRange === undefined ? {} : { range: anchorRange }),
    };
  }

  const commits = buildSeries(repo.git, head, options, log);
  const found = commits.findIndex((commit) => commit.sha === head.sha);
  return found < 0
    ? { repoName, ref, commits: [head], position: 0 }
    : { repoName, ref, commits, position: found };
}

/** The review header line: where in the series this commit is, and what it does. */
export function seriesTitle(review: ReviewSeries): string {
  if (review.position === null) {
    const count = review.commits.length;
    return `${review.repoName} ${count} commit${count === 1 ? "" : "s"} ${review.ref}`;
  }

  const head = review.commits[review.position];
  if (head === undefined) {
    return review.repoName;
  }

  const place = `${review.position + 1}/${review.commits.length}`;
  return `${review.repoName} ${place} ${head.abbrev} ${head.subject}`;
}
