# kelp/check — GitHub Action

Fail the PR when [Kelp](https://kelp.dev) detects **new** critical or high
security findings against the base branch. Passes when the PR doesn't
introduce anything gating.

Kelp scans your app's backend surface — Supabase (managed backends
included), edge functions, RLS policies, hardcoded secrets — and posts a
single, updated-in-place comment on the PR with the verdict.

## Setup

**One-time**: install the [Kelp GitHub App](https://github.com/apps/kelp-security)
on the repo and connect it at [kelp.dev/dashboard](https://kelp.dev/dashboard).

**Per repo**: add `.github/workflows/kelp-check.yml`:

```yaml
name: kelp/check
on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: Mic52M/kelp-action@v1
```

That's it — no API keys, no secrets. The workflow's ephemeral
`GITHUB_TOKEN` is what Kelp uses to prove which repo you're running in.

## Required status check

To make Kelp block merges, add `kelp/check` as a required status check in
**Settings → Branches → Branch protection rules** for `main`.

## Inputs

| Input | Default | Description |
|---|---|---|
| `kelp-url` | `https://kelp.dev` | Kelp API base URL. Override for staging or self-host. |
| `github-token` | `${{ github.token }}` | Token used to authenticate the workflow's identity to Kelp. |
| `fail-on` | `critical,high` | Comma-separated severities that fail the check when introduced by the PR. |
| `poll-timeout-seconds` | `300` | How long to wait for the scan to finish before giving up. |

## Outputs

| Output | Description |
|---|---|
| `scan-id` | The Kelp scan id (uuid) for this run. |
| `new-critical` / `new-high` / `new-medium` / `new-low` | Counts of new findings introduced by this PR. |
| `status` | Final scan status: `succeeded`, `failed`, `timeout`, `error`, or `skipped`. |

## How it works

1. Sends the PR head SHA, base SHA, and PR number to Kelp.
2. Kelp verifies the workflow's `GITHUB_TOKEN` by round-tripping
   `GET /repos/{owner}/{repo}` — a token that can read the repo proves the
   caller is running in that repo's workflow.
3. Kelp enqueues a scan pinned to the PR head commit.
4. The Action polls until the scan finishes (default 300s budget).
5. Fails the check when the PR introduces gating findings (default:
   critical or high) not present on the base branch.
6. Kelp posts one comment on the PR summarizing the verdict; it's updated
   in place on subsequent commits, not stacked.

## License

MIT — see [LICENSE](./LICENSE).
