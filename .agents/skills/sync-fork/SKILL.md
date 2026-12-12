---
name: sync-fork
description: Sync Hebilicious/deepseek-harness on heb with upstream master, pull the fork onto another machine, or update a fork patch. Use for DSH upgrades, including requests for the latest DeepSeek Harness. Retire changes that upstream now supports.
---

# Sync the DeepSeek Harness fork

The launcher at `~/.local/bin/dsh` runs source from `~/GitHub/deepseek-harness` on `heb`. T3 starts it with the ACP profile. Upgrade this checkout. An npm upgrade bypasses the fork's changes.

## Establish the base

Verify that `origin` points to Hebilicious/deepseek-harness and `upstream` to deepseek-ai/deepseek-harness. Fetch both. Save the exact `origin/heb` SHA for the push lease and rollback. Inspect `git status -sb` and the divergence from `origin/heb`. Preserve unpublished work. Other devices can have old copies of rebased commits, so compare the patch series before replaying local commits.

## Review every patch

Run `git log --reverse --oneline upstream/master..heb`. Read each patch, then inspect the current upstream implementation and tests for the same behavior, including renamed APIs, provider dependencies and profile configuration.

- **Drop anything supported upstream.** For example, once upstream lets a Codex subagent use the configured reasoning effort on its run turn, remove the fork commit that implements it. Verify the value reaches the actual request.
- For partial overlap, keep only the missing behavior. Remove superseded helpers, dependencies, tests and documentation. Check whether the active profile needs a setting renamed to use upstream's implementation.
- Keep one commit per remaining change. Fold adaptations into the commit they belong to. Regenerate derived files against the new tree.

## Prepare and verify

Work in a separate worktree so the launcher stays usable. Create a temporary branch at `upstream/master` and cherry-pick the retained changes in order, or use an interactive rebase there. Resolve conflicts against the current APIs. Check `git range-diff upstream/master heb HEAD` from the worktree and account for every dropped or changed patch.

Install the workspace dependencies with pnpm and verify a frozen install. Build the host addon with `pnpm run build:native-system`. Follow the repository's pre-push checks. Run focused tests for retained behavior and upstream replacements. Inspect workflow triggers and runner availability for the branch before relying on CI.

From the worktree, run `DSH_REPO="$PWD" dsh --version` and send an ACP initialize request to `DSH_REPO="$PWD" dsh acp`. Check the capabilities used by T3. ACP's agent version can differ from the CLI version.

## Publish and switch

Recheck the live checkout and remote for concurrent changes. Push the verified branch from the worktree with `git push --force-with-lease=refs/heads/heb:<saved-sha> origin HEAD:heb`. Stop on a lease failure and reconcile the new work. Fast-forward the fork's master from upstream with `git push origin upstream/master:master` when syncing upstream.

In the clean launcher checkout, fetch origin and move `heb` to `origin/heb` only after accounting for every local change. Install with `pnpm install --frozen-lockfile`, build the host addon, then check the CLI version and ACP initialization without the worktree override. New processes use the updated checkout. Remove the temporary worktree and branch after verification. Report which patches upstream replaced and which remain.

To pull onto another device, use just the checkout and verification steps. To change one fork patch, use `git commit --fixup=<commit>` and autosquash onto the existing merge base with upstream, then verify and publish `heb`.
