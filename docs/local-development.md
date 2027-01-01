# Local-main verification before pushing

For project-yapa, every change must be built and verified from the local `main`
checkout before it is pushed. `YAPA-LIFECYCLE-1` sets the lifecycle policy
field `pre_push_local_branch` to `main`, and the `finish` action enforces it:
finish refuses to push unless the repository-root checkout is on `main`, has a
clean working tree, and is at exactly the session branch HEAD.

That check guarantees the branch being pushed is the branch that was built and
verified from local main, and that no local-main commit is left behind. Finish
is the only supported push path in the workflow; do not push the session branch
directly.

## Prerequisites

- A clean local `main` checkout at the repository root, which is the checkout
  DSH loads YAPA from for local testing.
- A DSH profile whose `@vuldin/yapa` link resolves to the checkout's
  `packages/dsh`. Check it with:

  ```sh
  readlink -f ~/.dsh/profiles/desktop/node_modules/@vuldin/yapa
  ```

  The output must be `/path/to/yapa/packages/dsh`. If it is not, link the
  profile to the checkout using the
  [local dev note](../packages/dsh/install.md#local-dev-note-no-pnpm), then
  restart DSH. The profile defaults to `~/.dsh/profiles/desktop`; use your
  profile's path when it differs.

A remote merge's `post_merge` local install refresh may move a dev-linked
profile to the installed release. Before verifying the next change, link the
profile to the checkout again and restart DSH.

## Workflow

1. **Start from local main.** The session worktree branch is based on local
   `main` and must include its commits. If local main has moved since the
   branch started, merge it into the session branch before continuing:

   ```sh
   git -C <session-worktree> merge main
   ```

2. **Commit the change on the session branch.** Local main can only be advanced
   to committed work, so commit on the session branch before the local test.
   Leave generated release files out of a feature commit:

   ```sh
   git -C <session-worktree> add <changed-paths>
   git -C <session-worktree> commit -m "Task <id>: <title>"
   ```

3. **Make local main the session HEAD.** From the repository root, check out
   `main` and fast-forward it to the session branch. The checkout must stay
   clean.

   ```sh
   git -C <repository> switch main
   git -C <repository> merge --ff-only <session-branch>
   git -C <repository> status --short
   ```

   The status must print nothing. If the merge is not a fast-forward, local
   main has commits the session branch lacks: merge local main into the session
   branch, commit, and try again. If local main is dirty, commit or remove
   those changes in the session branch first; do not test against uncommitted
   local-main state.

4. **Build and verify from local main.** Run the build and the checks relevant
   to the change from the repository checkout, then exercise the change in
   DSH. For a plugin change, fully quit DSH and reopen it so the dev-linked
   profile loads the new build.

   ```sh
   cd <repository>
   npm run build
   ```

   The spec requires the change to be built and, when the DSH host loads the
   plugin, tested in DSH after a restart. Do not treat the local-branch check
   as a substitute for that verification.

5. **Push only through finish.** After local verification passes, use the
   action surface with action `finish` (`yapa_act` in DSH, `act` in MCP/Claude
   Code). Finish runs its required checks (including the YAPA review task) and
   re-checks the local-main state before it pushes the session branch, opens
   the pull request, runs the gates, and merges when the project policy allows.
   The pushed branch contains exactly the local-main commits that were
   verified.

   If finish reports that local-main verification is required, it did not push.
   Its reason names the failed condition. Fix the repository-root checkout
   (make it clean, switch it to `main`, or advance it to the session HEAD),
   build and verify again, resume the task if finish paused it, then finish
   again.

6. **Sync local main after the remote merge.** The post-merge install refresh
   may move a dev-linked DSH profile to the installed release, and the next
   change starts from the updated local main.

   ```sh
   git -C <repository> fetch origin
   git -C <repository> switch main
   git -C <repository> merge --ff-only origin/main
   ```

   Re-link the profile to the checkout before the next local verification, and
   handle the task's restart verification as usual.

## Opting in for another project

The gate is driven by the optional `pre_push_local_branch` field in a project's
`yapa-lifecycle` block: the repository-root checkout must be clean, on the
named branch, and at the session branch HEAD before finish may push. A project
with different local verification needs can set the field to its own branch
name, or omit it.
