#!/usr/bin/env bash
# Builds the browser runner from one commit and installs it on a static web host over SSH.
#
#   scripts/deploy-browser.sh <commit> [ssh-target] [web-root]
#
# The SSH target and web root come from the arguments or from PINE_RUNNER_DEPLOY_TARGET and
# PINE_RUNNER_DEPLOY_ROOT, for example `deploy@pine.example.com` and `/var/www/pine-runner`.
# The build runs in a clean export of the commit, so uncommitted files never ship. Each commit
# gets its own `releases/<commit>/` under the web root, and the `current` symlink that the web
# server serves moves to it with one rename. The host needs rsync and GNU coreutils.
set -euo pipefail

usage="usage: $0 <commit> [ssh-target] [web-root]"
commit=$(git rev-parse --verify "${1:?$usage}^{commit}")
target=${2:-${PINE_RUNNER_DEPLOY_TARGET:?$usage (or set PINE_RUNNER_DEPLOY_TARGET)}}
root=${3:-${PINE_RUNNER_DEPLOY_ROOT:?$usage (or set PINE_RUNNER_DEPLOY_ROOT)}}
if [[ ! $root =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "web root must be an absolute path of letters, digits, '.', '_', '-' and '/': $root" >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git archive "$commit" | tar -x -C "$work"
(
  cd "$work"
  bun install --frozen-lockfile
  bun test
  bun run typecheck
  bun run build
)
echo "$commit" >"$work/dist/commit.txt"
chmod -R u=rwX,go=rX "$work/dist"

release=$root/releases/$commit
ssh "$target" "mkdir -p $release"
rsync -rlpt --delete "$work/dist/" "$target:$release/"
ssh "$target" "cd $root && ln -sfn releases/$commit current.next && mv -T current.next current"
echo "$target:$root/current now serves $commit"
