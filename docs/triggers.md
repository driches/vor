# Trigger options

## Default: auto-trigger on every PR

The standard setup triggers Vor automatically on every pull request event (`opened`, `synchronize`, `reopened`, `ready_for_review`). See the [Getting started](https://driches.github.io/vor/overview/#getting-started) guide for the minimal workflow file.

## Manual-only (no auto-trigger)

To run Vor on demand instead of on every push, remove `pull_request` from the trigger and set `allow_auto_trigger: 'false'`:

```yaml
name: Vor
on:
  workflow_dispatch:
    inputs:
      pr_number:
        description: 'PR number to review'
        required: true
      model:
        description: 'Model to use (blank: .vor.yml, else the built-in default)'
        required: false
      dry_run:
        description: 'Log review instead of posting comments'
        required: false
        default: 'false'
        type: boolean

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: driches/vor@v0
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          allow_auto_trigger: 'false'
          pr_number: ${{ inputs.pr_number }}
          model: ${{ inputs.model }}
          dry_run: ${{ inputs.dry_run || 'false' }}
```

Then trigger manually: **Actions → Vor → Run workflow → enter PR number**.

> `pull_request_target` is always blocked regardless of `allow_auto_trigger` — fork PRs run with base-repo secrets, so Vor never auto-runs on them.

## Comment trigger (`/review`)

Trigger from a comment on the PR itself instead of the Actions tab. Re-triggering is just typing `/review` on the PR again — no navigation required.

```yaml
name: Vor (comment)
on:
  issue_comment:
    types: [created]

permissions: {}

jobs:
  guard:
    permissions:
      pull-requests: read
    if: >
      github.event.issue.pull_request &&
      contains(github.event.comment.body, '/review') &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)
    runs-on: ubuntu-latest
    outputs:
      same_repo: ${{ steps.head.outputs.same_repo }}
    steps:
      - id: head
        env:
          GH_TOKEN: ${{ github.token }}
          REPO: ${{ github.repository }}
          PR: ${{ github.event.issue.number }}
        run: |
          head="$(gh api "repos/$REPO/pulls/$PR" --jq '.head.repo.full_name')"
          if [ "$head" = "$REPO" ]; then
            echo "same_repo=true" >> "$GITHUB_OUTPUT"
          else
            echo "same_repo=false" >> "$GITHUB_OUTPUT"
          fi

  review:
    needs: guard
    if: needs.guard.outputs.same_repo == 'true'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      # issue_comment supplies the default branch commit. Vor reads the PR
      # diff through the API using pr_number.
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: driches/vor@v0
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          pr_number: ${{ github.event.issue.number }}
```

An owner, member or collaborator can type `/review` on a same-repository PR to request a review. The guard limits who can spend review credits and skips forks.

### Which code runs

An `issue_comment` job can access repository secrets and post reviews. A PR branch can change between the comment and checkout, so the example keeps the default branch commit selected by GitHub. Vor reads the PR diff over the API. Local searches and linters see the default branch. To run those checks against a trusted branch, select it when you dispatch the manual workflow above.

### Reviewing external fork PRs

To review a fork PR without exposing secrets to fork code: use a `workflow_dispatch` that checks out a trusted ref and reviews the fork PR by number (Vor reads its diff over the API). Pin the action to a release tag or commit SHA.
