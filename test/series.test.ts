import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configuredLimit,
  configuredMessageRows,
  configuredRange,
  DEFAULT_LIMIT,
  DEFAULT_MESSAGE_ROWS,
  readMessage,
  resolveSeries,
  seriesTitle,
  type GitRunner,
  type Repo,
  type SeriesOptions,
} from "../series.ts";

const REPO_ROOT = "/checkouts/demo";
const REPO_NAME = "demo";

/** Five commits, oldest first, as the fake repository knows them. */
const HISTORY = [
  { sha: "1111111111111111111111111111111111111111", abbrev: "1111111", subject: "first" },
  { sha: "2222222222222222222222222222222222222222", abbrev: "2222222", subject: "second" },
  { sha: "3333333333333333333333333333333333333333", abbrev: "3333333", subject: "third" },
  { sha: "4444444444444444444444444444444444444444", abbrev: "4444444", subject: "fourth" },
  { sha: "5555555555555555555555555555555555555555", abbrev: "5555555", subject: "fifth" },
];

const DEFAULTS: SeriesOptions = { range: null, limit: DEFAULT_LIMIT };

/** The revision range the extension reaches for when nothing is configured. */
const UNPUSHED = "@{upstream}..HEAD";

interface FakeRepo {
  git: GitRunner;
  repo: Repo;
  calls: string[][];
  jjCalls: string[][];
}

/** What the fake jj knows: where its root is, and what each revset holds. */
interface FakeJj {
  root: string;
  revsets: Record<string, string[]>;
}

/**
 * A git that answers from `HISTORY` instead of a checkout.
 *
 * The seam exists so these tests never write history: a fixture repository
 * would need real commits, and the logic under test is which revisions get
 * asked for, not whether git can produce them.
 */
function fakeRepo(
  options: { ranges?: Record<string, string[]>; repoRoot?: string | null; jj?: FakeJj } = {},
): FakeRepo {
  const calls: string[][] = [];
  const jjCalls: string[][] = [];
  const byRev = new Map<string, (typeof HISTORY)[number]>();
  for (const commit of HISTORY) {
    byRev.set(commit.sha, commit);
    byRev.set(commit.abbrev, commit);
  }
  byRev.set("HEAD", HISTORY[HISTORY.length - 1]!);

  const git: GitRunner = (args) => {
    calls.push([...args]);

    if (args[0] === "rev-parse") {
      return options.repoRoot === undefined ? REPO_ROOT : options.repoRoot;
    }

    if (args[0] === "log") {
      const asking = args.includes("--date=short");
      const commit = byRev.get((asking ? args[5] : args[4]) ?? "");
      if (commit === undefined) {
        return null;
      }
      if (!asking) {
        return `${commit.sha}\0${commit.abbrev}\0${commit.subject}`;
      }
      return commit.abbrev === "3333333"
        ? `Ada Lovelace\u00002026-08-01`
        : `Ada Lovelace\u00002026-08-01\u0000body of ${commit.abbrev}\n`;
    }

    if (args[0] === "rev-list" && args[1] === "--reverse") {
      // Two shapes reach here: a configured range asks for all of it, the
      // unpushed default asks for the newest `limit`, which git counts from
      // the newest end before reversing.
      const limited = args[2] === "-n";
      const range = options.ranges?.[(limited ? args[4] : args[2]) ?? ""];
      if (range === undefined) {
        return null;
      }
      return (limited ? range.slice(-Number(args[3])) : range).join("\n");
    }

    if (args[0] === "rev-list" && args[1] === "-n") {
      const limit = Number(args[2]);
      const head = byRev.get(args[3] ?? "");
      if (head === undefined) {
        return null;
      }
      const upTo = HISTORY.slice(0, HISTORY.findIndex((commit) => commit.sha === head.sha) + 1);
      return upTo.slice(-limit).reverse().map((commit) => commit.sha).join("\n");
    }

    return null;
  };

  // A jj that answers only for a configured root, the way a checkout with no
  // `.jj` makes every jj command fail. A revset it does not know is a revset
  // jj rejects, which is a failed command rather than an empty answer.
  const jj: GitRunner = (args) => {
    jjCalls.push([...args]);
    if (options.jj === undefined) {
      return null;
    }
    if (args[0] === "root") {
      return options.jj.root;
    }
    if (args[0] === "log") {
      const revset = args.find((arg) => arg.startsWith("--revisions="))?.slice("--revisions=".length);
      const limit = Number(args[args.indexOf("--limit") + 1]);
      const listed = options.jj.revsets[revset ?? ""];
      return listed === undefined ? null : listed.slice(-limit).join("\n");
    }
    return null;
  };

  return { git, repo: { git, jj }, calls, jjCalls };
}

function silent(): (message: string) => void {
  return () => {};
}

test("a working-tree review is left alone", () => {
  const { repo } = fakeRepo();
  const logs: string[] = [];

  const review = resolveSeries(`${REPO_NAME} working copy`, repo, DEFAULTS, (m) => logs.push(m));

  assert.equal(review, null);
  assert.deepEqual(logs, []);
});

test("a title from another repository is left alone", () => {
  const { repo } = fakeRepo();

  assert.equal(resolveSeries("other show HEAD", repo, DEFAULTS, silent()), null);
});

test("a review outside a repository is left alone", () => {
  const { repo } = fakeRepo({ repoRoot: null });

  assert.equal(resolveSeries(`${REPO_NAME} show HEAD`, repo, DEFAULTS, silent()), null);
});

test("an unreadable ref reports itself and changes nothing", () => {
  const { repo } = fakeRepo();
  const logs: string[] = [];

  const review = resolveSeries(`${REPO_NAME} show v9.9.9`, repo, DEFAULTS, (m) => logs.push(m));

  assert.equal(review, null);
  assert.match(logs.join("\n"), /cannot read a commit for ref "v9\.9\.9"/);
});

test("the series ends at the reviewed commit, oldest first", () => {
  const { repo } = fakeRepo();

  const review = resolveSeries(`${REPO_NAME} show ${HISTORY[2]!.abbrev}`, repo, DEFAULTS, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["1111111", "2222222", "3333333"]);
  assert.equal(review?.position, 2);
  assert.equal(review?.repoName, REPO_NAME);
});

test("the commits not yet pushed are the series when nothing is configured", () => {
  const { repo } = fakeRepo({ ranges: { [UNPUSHED]: HISTORY.slice(2).map((commit) => commit.sha) } });

  const review = resolveSeries(`${REPO_NAME} show ${HISTORY[3]!.abbrev}`, repo, DEFAULTS, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["3333333", "4444444", "5555555"]);
  assert.equal(review?.position, 1, "the commits above the reviewed one are what `n` steps through");
});

test("the unpushed series is bounded by the limit", () => {
  const { repo, calls } = fakeRepo({ ranges: { [UNPUSHED]: HISTORY.map((commit) => commit.sha) } });

  const review = resolveSeries(`${REPO_NAME} show HEAD`, repo, { range: null, limit: 2 }, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["4444444", "5555555"]);
  assert.ok(
    !calls.some((call) => call[0] === "rev-list" && call[1] === "-n"),
    "the unpushed range answered, so no walk back through history followed",
  );
});

test("a branch with no upstream falls back to recent history", () => {
  const { repo, calls } = fakeRepo();

  const review = resolveSeries(`${REPO_NAME} show HEAD`, repo, { range: null, limit: 2 }, silent());

  assert.ok(calls.some((call) => call.includes(UNPUSHED)), "the upstream is asked for first");
  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["4444444", "5555555"]);
});

test("a reviewed commit that is already pushed falls back without complaining", () => {
  const { repo } = fakeRepo({ ranges: { [UNPUSHED]: HISTORY.slice(3).map((commit) => commit.sha) } });
  const logs: string[] = [];

  const review = resolveSeries(`${REPO_NAME} show ${HISTORY[1]!.abbrev}`, repo, DEFAULTS, (m) =>
    logs.push(m),
  );

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["1111111", "2222222"]);
  assert.deepEqual(logs, [], "nothing was configured, so nothing went unhonoured");
});

test("a configured range wins over the unpushed commits", () => {
  const range = "main..topic";
  const { repo } = fakeRepo({
    ranges: {
      [range]: HISTORY.slice(1, 4).map((commit) => commit.sha),
      [UNPUSHED]: [HISTORY[4]!.sha],
    },
  });

  const review = resolveSeries(
    `${REPO_NAME} show ${HISTORY[2]!.abbrev}`,
    repo,
    { range, limit: 20 },
    silent(),
  );

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["2222222", "3333333", "4444444"]);
});

test("a configured range that contains the commit is the series", () => {
  const range = "main..topic";
  const { repo } = fakeRepo({ ranges: { [range]: HISTORY.slice(1, 4).map((commit) => commit.sha) } });

  const review = resolveSeries(`${REPO_NAME} show ${HISTORY[2]!.abbrev}`, repo, { range, limit: 20 }, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["2222222", "3333333", "4444444"]);
  assert.equal(review?.position, 1);
});

test("a configured range without the commit falls back and says so", () => {
  const range = "main..topic";
  const { repo } = fakeRepo({ ranges: { [range]: [HISTORY[4]!.sha] } });
  const logs: string[] = [];

  const review = resolveSeries(
    `${REPO_NAME} show ${HISTORY[1]!.abbrev}`,
    repo,
    { range, limit: 20 },
    (m) => logs.push(m),
  );

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["1111111", "2222222"]);
  assert.equal(review?.position, 1);
  assert.match(logs.join("\n"), /range "main\.\.topic" does not contain 2222222/);
});

test("the limit bounds how much history one review gathers", () => {
  const { repo, calls } = fakeRepo();

  const review = resolveSeries(`${REPO_NAME} show HEAD`, repo, { range: null, limit: 2 }, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["4444444", "5555555"]);
  assert.ok(calls.some((call) => call[0] === "rev-list" && call[2] === "2"));
});

test("a range given to `hunk show` is the series, shown whole", () => {
  const range = "1111111..4444444";
  const { repo } = fakeRepo({ ranges: { [range]: HISTORY.slice(1, 4).map((commit) => commit.sha) } });

  const review = resolveSeries(`${REPO_NAME} show ${range}`, repo, DEFAULTS, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["2222222", "3333333", "4444444"]);
  assert.equal(review?.position, null, "no one commit of the range is under review");
  assert.equal(review === null ? null : seriesTitle(review), "demo 3 commits 1111111..4444444");
  assert.equal(review?.range, range, "the range is remembered so it can be reopened");
});

test("a range given to `hunk show` wins over a configured one", () => {
  const range = "2222222...5555555";
  const { repo } = fakeRepo({
    ranges: {
      [range]: HISTORY.slice(2).map((commit) => commit.sha),
      "main..topic": HISTORY.slice(0, 2).map((commit) => commit.sha),
    },
  });

  const review = resolveSeries(`${REPO_NAME} show ${range}`, repo, { range: "main..topic", limit: 20 }, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["3333333", "4444444", "5555555"]);
});

test("a range that holds no commits says so and changes nothing", () => {
  const range = "5555555..1111111";
  const { repo } = fakeRepo({ ranges: { [range]: [] } });
  const logs: string[] = [];

  const review = resolveSeries(`${REPO_NAME} show ${range}`, repo, DEFAULTS, (m) => logs.push(m));

  assert.equal(review, null);
  assert.match(logs.join("\n"), /"5555555\.\.1111111" names no commits/);
});

test("a revision beginning with a dash never reaches git", () => {
  const { repo, calls } = fakeRepo();

  assert.equal(resolveSeries(`${REPO_NAME} show --all..HEAD`, repo, DEFAULTS, silent()), null);
  assert.ok(!calls.some((call) => call.includes("--all..HEAD")));
});

/** A colocated repository: jj and git share one root and one set of commits. */
function colocated(revsets: Record<string, string[]>, ranges: Record<string, string[]> = {}): FakeRepo {
  return fakeRepo({ ranges, jj: { root: REPO_ROOT, revsets } });
}

test("in a colocated repository the revision is a jj revset", () => {
  const { repo, calls } = colocated({ "@-": [HISTORY[2]!.sha] });

  const review = resolveSeries(`${REPO_NAME} show @-`, repo, { range: null, limit: 3 }, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["1111111", "2222222", "3333333"]);
  assert.equal(review?.position, 2);
  assert.ok(!calls.some((call) => call.includes("@-")), "git is never asked what `@-` means");
});

test("a jj revset naming several commits is the series, oldest first", () => {
  const revset = "1111111-..4444444";
  const { repo, jjCalls } = colocated({ [revset]: HISTORY.slice(0, 4).map((commit) => commit.sha) });

  const review = resolveSeries(`${REPO_NAME} show ${revset}`, repo, DEFAULTS, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), [
    "1111111",
    "2222222",
    "3333333",
    "4444444",
  ]);
  assert.equal(review?.position, null);
  const asked = jjCalls.find((call) => call[0] === "log");
  assert.ok(asked?.includes("--reversed"), "jj lists newest first unless told otherwise");
  assert.ok(asked?.includes(`--revisions=${revset}`), "the revset travels as one argument");
});

test("a git range that jj reads as an empty revset is not reread with git", () => {
  // `A~..B` parses in jj as `A ~ ..B`, the part of A that is not an ancestor
  // of B, which is nothing. Hunk's jj backend showed nothing for it either, so
  // a series of git's eighteen commits would describe a review that is not
  // on screen.
  const revset = "1111111~..4444444";
  const { repo, calls } = colocated(
    { [revset]: [] },
    { [revset]: HISTORY.slice(0, 4).map((commit) => commit.sha) },
  );
  const logs: string[] = [];

  const review = resolveSeries(`${REPO_NAME} show ${revset}`, repo, DEFAULTS, (m) => logs.push(m));

  assert.equal(review, null);
  assert.match(logs.join("\n"), /names no commits/);
  assert.ok(!calls.some((call) => call[0] === "rev-list"));
});

test("a revision jj rejects is read with git, as `vcs = \"git\"` would have", () => {
  const { repo } = colocated({});

  const review = resolveSeries(`${REPO_NAME} show HEAD`, repo, { range: null, limit: 2 }, silent());

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["4444444", "5555555"]);
});

test("a git repository nested inside a jj one is reviewed through git", () => {
  const { repo, jjCalls } = fakeRepo({ jj: { root: "/checkouts", revsets: {} } });

  const review = resolveSeries(`${REPO_NAME} show HEAD`, repo, { range: null, limit: 2 }, silent());

  assert.equal(review?.position, 1);
  assert.ok(!jjCalls.some((call) => call[0] === "log"), "the nearer repository is the git one");
});

test("stepping out of a jj range keeps the range as the series", () => {
  const { repo } = colocated({ [HISTORY[2]!.sha]: [HISTORY[2]!.sha] });
  const range = HISTORY.slice(1, 4);

  const review = resolveSeries(`${REPO_NAME} show ${HISTORY[2]!.sha}`, repo, DEFAULTS, silent(), range);

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["2222222", "3333333", "4444444"]);
  assert.equal(review?.position, 1);
});

test("a commit stepped to inside a range still knows the range", () => {
  const { repo } = colocated({ [HISTORY[2]!.sha]: [HISTORY[2]!.sha] });

  const review = resolveSeries(
    `${REPO_NAME} show ${HISTORY[2]!.sha}`,
    repo,
    DEFAULTS,
    silent(),
    HISTORY.slice(1, 4),
    "2222222-..4444444",
  );

  assert.equal(review?.range, "2222222-..4444444");
});

test("a commit outside the range on screen leaves the range behind", () => {
  const { repo } = colocated({ [HISTORY[4]!.sha]: [HISTORY[4]!.sha] });

  const review = resolveSeries(
    `${REPO_NAME} show ${HISTORY[4]!.sha}`,
    repo,
    DEFAULTS,
    silent(),
    HISTORY.slice(1, 4),
    "2222222-..4444444",
  );

  assert.equal(review?.range, undefined, "the series was rebuilt, so `a` has nothing to reopen");
});

test("a configured range never reaches git as an option", () => {
  assert.equal(configuredRange({ range: "--all" }), null);
  assert.equal(configuredRange({ range: "-p" }), null);
  assert.equal(configuredRange({ range: "  " }), null);
  assert.equal(configuredRange({ range: 3 }), null);
  assert.equal(configuredRange(undefined), null);
  assert.equal(configuredRange({ range: " main..HEAD " }), "main..HEAD");
});

test("a configured limit is clamped to a usable count", () => {
  assert.equal(configuredLimit({ limit: 3.9 }), 3);
  assert.equal(configuredLimit({ limit: 0 }), 1);
  assert.equal(configuredLimit({ limit: -5 }), 1);
  assert.equal(configuredLimit({ limit: 5_000 }), 500);
  assert.equal(configuredLimit({ limit: Number.NaN }), DEFAULT_LIMIT);
  assert.equal(configuredLimit({}), DEFAULT_LIMIT);
});

test("the header names the position, the commit, and what it does", () => {
  assert.equal(
    seriesTitle({ repoName: REPO_NAME, ref: "2222222", commits: HISTORY.slice(0, 3), position: 1 }),
    "demo 2/3 2222222 second",
  );
});

test("stepping inside the series on screen keeps that series", () => {
  const { repo, calls } = fakeRepo();
  const anchor = HISTORY.slice(1, 4);

  const review = resolveSeries(
    `${REPO_NAME} show ${HISTORY[1]!.abbrev}`,
    repo,
    DEFAULTS,
    silent(),
    anchor,
  );

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["2222222", "3333333", "4444444"]);
  assert.equal(review?.position, 0, "the position moves, the series does not");
  assert.ok(
    !calls.some((call) => call[0] === "rev-list"),
    "a held series needs no history walk at all",
  );
});

test("opening a commit outside the series on screen rebuilds it", () => {
  const { repo } = fakeRepo();

  const review = resolveSeries(
    `${REPO_NAME} show ${HISTORY[4]!.abbrev}`,
    repo,
    { range: null, limit: 2 },
    silent(),
    [HISTORY[0]!, HISTORY[1]!],
  );

  assert.deepEqual(review?.commits.map((commit) => commit.abbrev), ["4444444", "5555555"]);
  assert.equal(review?.position, 1);
});

test("the reviewed commit's message is read whole", () => {
  const { git } = fakeRepo();

  assert.deepEqual(readMessage(git, HISTORY[1]!.sha), {
    author: "Ada Lovelace",
    date: "2026-08-01",
    body: "body of 2222222",
  });
});

test("a subject-only commit has an empty body, not a missing message", () => {
  const { git } = fakeRepo();

  assert.deepEqual(readMessage(git, HISTORY[2]!.sha), {
    author: "Ada Lovelace",
    date: "2026-08-01",
    body: "",
  });
});

test("a message git cannot produce is no message", () => {
  const { git } = fakeRepo();

  assert.equal(readMessage(git, "v9.9.9"), null);
});

test("the message pane's starting height comes from configuration", () => {
  assert.equal(configuredMessageRows({ messageRows: 24 }), 24);
  assert.equal(configuredMessageRows({ messageRows: 12.7 }), 12);
  assert.equal(configuredMessageRows({}), DEFAULT_MESSAGE_ROWS);
  assert.equal(configuredMessageRows(undefined), DEFAULT_MESSAGE_ROWS);
  assert.equal(configuredMessageRows({ messageRows: "tall" }), DEFAULT_MESSAGE_ROWS);
});

test("a starting height stays inside what a pane can hold", () => {
  assert.equal(configuredMessageRows({ messageRows: 0 }), 3);
  assert.equal(configuredMessageRows({ messageRows: -20 }), 3);
  assert.equal(configuredMessageRows({ messageRows: 5_000 }), 60);
});
