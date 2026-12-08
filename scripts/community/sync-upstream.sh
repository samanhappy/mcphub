#!/usr/bin/env bash
# Called only from the fork's trusted default branch.
set -Eeuo pipefail
tag=$(gh api repos/samanhappy/mcphub/releases/latest --jq .tag_name)
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
git fetch --no-tags https://github.com/samanhappy/mcphub.git "refs/tags/$tag"
sha=$(git rev-parse 'FETCH_HEAD^{commit}')
[[ "$sha" =~ ^[0-9a-f]{40}$ ]]
git fetch --no-tags origin refs/heads/upstream:refs/remotes/origin/upstream
mirror=$(git rev-parse refs/remotes/origin/upstream)
if git merge-base --is-ancestor "$mirror" "$sha"; then
  if [[ "$DRY_RUN" != true && "$sha" != "$mirror" ]]; then
    git push origin "$sha:refs/heads/upstream"
  fi
elif git merge-base --is-ancestor "$sha" "$mirror"; then
  echo "Mirror already contains $tag"
else
  echo "Mirror diverged; manual review required" >&2
  exit 1
fi
if git merge-base --is-ancestor "$sha" HEAD; then
  echo "Current main already contains $tag ($sha)"
  exit 0
fi
branch="sync/upstream-$tag"
if [[ "$DRY_RUN" == true ]]; then
  echo "Would propose $tag ($sha) via $branch"
  exit 0
fi
existing=$(git ls-remote --heads origin "refs/heads/$branch" | cut -f1)
if [[ -z "$existing" ]]; then
  git push origin "$sha:refs/heads/$branch"
elif [[ "$existing" != "$sha" ]]; then
  echo "Existing sync branch has unexpected commit; manual review required" >&2
  exit 1
fi
pr=$(gh pr list --repo Estcool9/mcphub --base main --head "$branch" --state all --json number --jq '.[0].number // empty')
if [[ -n "$pr" ]]; then
  echo "Review PR #$pr"
else
  gh pr create --repo Estcool9/mcphub --base main --head "$branch" --draft \
    --title "chore(upstream): review $tag" \
    --body "Upstream stable release $tag ($sha). Review changelog, conflicts, security and full CI. Do not merge until compatibility gates pass."
fi
