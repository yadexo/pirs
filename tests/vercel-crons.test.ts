/**
 * The Vercel Cron entries, ready for the move off cron-job.org
 * (docs/operations/go-live-checklist.md D-1 to D-3, runbook in §D.2).
 *
 * They live in docs/operations/vercel-crons.json, not vercel.json, while the
 * project is on Vercel Hobby: Hobby refuses any cron that runs more than once
 * a day, and refuses the whole deployment with it. Moving them into
 * vercel.json is the switch-over itself — at that point the last test below
 * is flipped, deliberately, in the same commit.
 *
 * lib/cron/jobs.ts imports the database, so the job names are read from its
 * source rather than by importing it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

type Cron = { path: string; schedule: string };
const READY: { crons: Cron[] } = JSON.parse(readFileSync("docs/operations/vercel-crons.json", "utf8"));
const VERCEL = JSON.parse(readFileSync("vercel.json", "utf8"));
const JOBS_SOURCE = readFileSync("lib/cron/jobs.ts", "utf8");
const CHECKLIST = readFileSync("docs/operations/go-live-checklist.md", "utf8");

/** The keys of CRON_JOBS: each `async name() {` at the object's top level. */
const jobNames = [...JOBS_SOURCE.matchAll(/^ {2}async (\w+)\(\)/gm)].map((m) => m[1]!);

describe("the cron entries waiting for Vercel Pro", () => {
  it("cover every job exactly once, and nothing else", () => {
    expect(jobNames.length).toBeGreaterThan(0);
    const jobs = READY.crons.map((c) => c.path.replace(/^\/api\/cron\//, ""));
    expect([...jobs].sort()).toEqual([...jobNames].sort());
    for (const c of READY.crons) expect(c.path).toMatch(/^\/api\/cron\/\w+$/);
  });

  it("run on the schedules the checklist documents (§D.1)", () => {
    for (const c of READY.crons) {
      const job = c.path.split("/").pop();
      expect(CHECKLIST, job).toContain(`| \`${job}\` |`);
      const row = CHECKLIST.split("\n").find((l) => l.startsWith(`| \`${job}\` |`))!;
      expect(row, job).toContain(`\`${c.schedule}\``);
    }
  });

  it("are not in vercel.json yet: Vercel Hobby would refuse the deployment", () => {
    expect(VERCEL.crons).toBeUndefined();
  });
});
