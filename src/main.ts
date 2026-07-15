// kelp/check — GitHub Action entry point (#36 Phase 3).
//
// Runs on `pull_request` events. Enqueues a Kelp scan pinned to the PR head
// SHA, polls until it finishes (or the poll budget expires), then either
// passes the check or fails it via core.setFailed based on the number of
// NEW critical/high findings the PR introduced against the base branch.
//
// Auth model: the workflow's ephemeral `GITHUB_TOKEN` is sent to Kelp as a
// bearer, and Kelp verifies it by round-tripping GET /repos/{owner}/{repo}.
// There is no Kelp-side API key to configure — installing the Kelp GitHub
// App on the repo's org is the only setup step.

import * as core from "@actions/core";
import * as github from "@actions/github";

interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

interface FromActionResponse {
  scanId: string;
  statusUrl: string;
}

interface StatusResponse {
  scanId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  headSha: string | null;
  baseSha: string | null;
  finishedAt: string | null;
  counts: SeverityCounts;
  newFindings: SeverityCounts;
  reportSlug: string | null;
}

type Severity = keyof SeverityCounts;

const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];

function parseFailOn(raw: string): Set<Severity> {
  const out = new Set<Severity>();
  for (const part of raw.split(",")) {
    const s = part.trim().toLowerCase();
    if ((SEVERITIES as readonly string[]).includes(s)) out.add(s as Severity);
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Body for the from-action POST — kept in one place so a schema change on
 *  the server is caught by the type checker here. */
interface EnqueueBody {
  repo: string;
  headSha: string;
  baseSha: string;
  prNumber: number;
}

async function enqueueScan(
  kelpUrl: string,
  token: string,
  body: EnqueueBody,
): Promise<FromActionResponse> {
  const res = await fetch(`${kelpUrl}/api/scan/from-action`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let hint = "";
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error === "repo_not_connected") {
        hint =
          " — this repo isn't connected to Kelp yet. Sign in at https://kelp.dev/dashboard and connect it, then re-run the check.";
      } else if (parsed.error === "repo_mismatch" || parsed.error === "invalid_github_token") {
        hint =
          " — Kelp couldn't verify the workflow's GITHUB_TOKEN. Make sure the workflow's `permissions:` grants at least `contents: read`.";
      } else if (parsed.error === "rate_limited") {
        hint = " — your Kelp plan doesn't allow this trigger. Upgrade at https://kelp.dev/pricing.";
      }
    } catch {
      /* body wasn't JSON */
    }
    throw new Error(`Kelp enqueue failed (${res.status}): ${text.slice(0, 200)}${hint}`);
  }
  return JSON.parse(text) as FromActionResponse;
}

async function fetchStatus(
  kelpUrl: string,
  token: string,
  repo: string,
  scanId: string,
): Promise<StatusResponse> {
  const res = await fetch(`${kelpUrl}/api/scan/status/${scanId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Kelp-Repo": repo,
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Kelp status failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as StatusResponse;
}

function isTerminal(status: StatusResponse["status"]): boolean {
  return status === "succeeded" || status === "failed";
}

function totalOf(counts: SeverityCounts, keys: Iterable<Severity>): number {
  let n = 0;
  for (const k of keys) n += counts[k];
  return n;
}

function summarize(counts: SeverityCounts): string {
  const parts: string[] = [];
  for (const s of SEVERITIES) {
    if (counts[s] > 0) parts.push(`${counts[s]} ${s}`);
  }
  return parts.length > 0 ? parts.join(", ") : "none";
}

async function run(): Promise<void> {
  // 1. Read context and inputs.
  const ctx = github.context;
  if (ctx.eventName !== "pull_request" && ctx.eventName !== "pull_request_target") {
    core.warning(
      `kelp/check only runs on pull_request events (got '${ctx.eventName}'). Skipping.`,
    );
    core.setOutput("status", "skipped");
    return;
  }

  const pr = ctx.payload.pull_request as
    | { number?: number; head?: { sha?: string }; base?: { sha?: string } }
    | undefined;
  const prNumber = pr?.number;
  const headSha = pr?.head?.sha;
  const baseSha = pr?.base?.sha;
  const repo = `${ctx.repo.owner}/${ctx.repo.repo}`;
  if (!prNumber || !headSha || !baseSha) {
    throw new Error(
      `Missing pull_request context (prNumber=${prNumber}, headSha=${headSha}, baseSha=${baseSha}).`,
    );
  }

  const kelpUrl = (core.getInput("kelp-url") || "https://kelp.dev").replace(/\/+$/, "");
  const token = core.getInput("github-token", { required: true });
  const failOn = parseFailOn(core.getInput("fail-on") || "critical,high");
  const pollTimeoutSec = Math.max(30, Number(core.getInput("poll-timeout-seconds") || "300"));

  core.info(`Kelp: ${kelpUrl}`);
  core.info(`Repo: ${repo}  PR: #${prNumber}  head: ${headSha.slice(0, 7)}  base: ${baseSha.slice(0, 7)}`);
  core.info(`Fail-on: ${[...failOn].join(", ")}   Poll budget: ${pollTimeoutSec}s`);

  // 2. Enqueue.
  const enqueue = await enqueueScan(kelpUrl, token, {
    repo,
    headSha,
    baseSha,
    prNumber,
  });
  core.setOutput("scan-id", enqueue.scanId);
  core.info(`Scan enqueued: ${enqueue.scanId}`);

  // 3. Poll until terminal or timeout. 5s cadence — the server-side scan
  //    typically takes tens of seconds for the passive path.
  const deadline = Date.now() + pollTimeoutSec * 1000;
  let last: StatusResponse | null = null;
  while (Date.now() < deadline) {
    try {
      last = await fetchStatus(kelpUrl, token, repo, enqueue.scanId);
    } catch (e) {
      core.warning(`polling error (will retry): ${e instanceof Error ? e.message : String(e)}`);
      await sleep(5000);
      continue;
    }
    if (isTerminal(last.status)) break;
    core.info(`  … ${last.status}`);
    await sleep(5000);
  }

  if (!last || !isTerminal(last.status)) {
    core.setOutput("status", "timeout");
    core.setFailed(
      `Kelp scan didn't finish within ${pollTimeoutSec}s. Increase poll-timeout-seconds or re-run.`,
    );
    return;
  }

  // 4. Report + decide.
  const nf = last.newFindings;
  core.setOutput("status", last.status);
  core.setOutput("new-critical", String(nf.critical));
  core.setOutput("new-high", String(nf.high));
  core.setOutput("new-medium", String(nf.medium));
  core.setOutput("new-low", String(nf.low));

  core.info("");
  core.info(`Scan finished: ${last.status}`);
  core.info(`Findings new to this PR: ${summarize(nf)}`);
  core.info(`Findings open on project: ${summarize(last.counts)}`);

  if (last.status === "failed") {
    core.setFailed("Kelp scan errored — see the PR comment or the Kelp dashboard for details.");
    return;
  }

  const gating = totalOf(nf, failOn);
  if (gating > 0) {
    const gatingSummary = [...failOn]
      .filter((s) => nf[s] > 0)
      .map((s) => `${nf[s]} ${s}`)
      .join(", ");
    core.setFailed(`This PR introduces ${gatingSummary} finding(s). See the kelp/check comment on the PR.`);
    return;
  }

  core.info("No new gating findings — check passes.");
}

run().catch((e) => {
  core.setOutput("status", "error");
  core.setFailed(e instanceof Error ? e.message : String(e));
});
