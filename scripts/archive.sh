#!/usr/bin/env bash
set -euo pipefail

# Git credentials are configured by the deterministic publish job, not the agent.
# The archive lives on the default branch. New files go to one rolling pull
# request branch. While its pull request is open, later runs restore from that
# branch so unmerged documents are not downloaded again.
# Usage: archive.sh restore <dir> | publish <results-dir> <archive-revision>
# Set DEFAULT_BRANCH, optionally ARCHIVE_BRANCH, and GH_TOKEN for gh.
mode="${1:?Expected restore or publish}"
destination="${2:?Expected archive directory}"
default_branch="${DEFAULT_BRANCH:?Set DEFAULT_BRANCH}"
branch="${ARCHIVE_BRANCH:-automation/vancouver-council}"

open_pr() {
  gh pr list --head "$branch" --base "$default_branch" --state open \
    --json url --jq '.[0].url // ""'
}

remote_sha() {
  git ls-remote --heads origin "refs/heads/$1" | cut -f1
}

source_ref() {
  if [[ -n "$1" ]]; then printf '%s\n' "$branch"; else printf '%s\n' "$default_branch"; fi
}

if [[ "$mode" == "restore" ]]; then
  mkdir -p "$destination/vancoouver"
  source_ref="$(source_ref "$(open_pr)")"
  sha="$(remote_sha "$source_ref")"
  tree=""
  if [[ -n "$sha" ]]; then
    git fetch --quiet --no-tags --depth=1 origin "$source_ref"
    tree="$(git rev-parse --verify --quiet FETCH_HEAD:vancoouver || true)"
    if [[ -n "$tree" ]]; then git archive FETCH_HEAD vancoouver | tar -x -C "$destination"; fi
  fi
  # Store the selected ref, commit, and archive tree to detect stale collection.
  printf '%s\n%s\n%s\n' "$source_ref" "$sha" "$tree" > "$destination/archive-revision"
elif [[ "$mode" == "publish" ]]; then
  { read -r expected_ref; read -r expected_sha; read -r expected_tree; } < "${3:?Expected archive revision file}"
  pr_url="$(open_pr)"
  source_ref="$(source_ref "$pr_url")"
  branch_sha="$(remote_sha "$branch")"
  source_sha="$(remote_sha "$source_ref")"
  work="$(mktemp -d)"
  # This path is created by mktemp above and contains only this publish's clone.
  trap 'rm -rf "$work"' EXIT
  git init --quiet --object-format="$(git rev-parse --show-object-format)" "$work"
  git -C "$work" remote add origin "$(git remote get-url origin)"
  # Carry any checkout-scoped authentication into this separate Git directory.
  while IFS= read -r key; do
    git -C "$work" config "$key" "$(git config --get "$key")"
  done < <(git config --name-only --get-regexp '^http\..*\.extraheader$' || true)
  if [[ -n "$source_sha" ]]; then
    git -C "$work" fetch --quiet --no-tags --depth=1 origin "$source_ref"
    git -C "$work" checkout --quiet -b "$branch" FETCH_HEAD
    tree="$(git -C "$work" rev-parse --verify --quiet "HEAD:vancoouver" || true)"
  else
    git -C "$work" checkout --quiet --orphan "$branch"
    tree=""
  fi
  # Ignore unrelated commits, but reject archive changes made after collection.
  if [[ "$source_ref" != "$expected_ref" || "$tree" != "$expected_tree" ]] ||
     [[ "$source_ref" == "$branch" && "$source_sha" != "$expected_sha" ]]; then
    echo "Archive changed since collection; retry collection before publishing." >&2
    exit 1
  fi
  rm -rf "$work/vancoouver"
  cp -R "$destination/vancoouver" "$work/"
  git -C "$work" add -A vancoouver
  changed=false
  if ! git -C "$work" diff --cached --quiet; then
    changed=true
    git -C "$work" config user.name "github-actions[bot]"
    git -C "$work" config user.email "41898282+github-actions[bot]@users.noreply.github.com"
    git -C "$work" commit --quiet \
      -m "Archive Vancouver council agendas and recorded votes" \
      -m "Add newly downloaded documents and their validated extraction results. Existing files are retained so daily runs do not download them again." \
      -m "Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>"
    # Without an open pull request, the rolling branch restarts from the
    # default branch. The lease rejects a branch that moved during this run.
    git -C "$work" push --quiet --force-with-lease="refs/heads/$branch:$branch_sha" \
      origin "HEAD:refs/heads/$branch"
    if [[ -z "$pr_url" ]]; then
      pr_url="$(gh pr create --base "$default_branch" --head "$branch" \
        --title "Archive Vancouver council agendas and recorded votes" \
        --body "Automated daily archive update. New documents and extracted JSON were validated against the repository schemas. Merge this pull request to add them to the archive. Later runs add commits here until it is merged.")"
    fi
  fi
  echo "Pull request: ${pr_url:-none}"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'changed=%s\npr_url=%s\n' "$changed" "$pr_url" >> "$GITHUB_OUTPUT"
  fi
else
  echo "Unknown archive operation: $mode" >&2
  exit 1
fi
