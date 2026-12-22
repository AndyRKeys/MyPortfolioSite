#!/usr/bin/env bash
# git-ownership-lib.sh — detect files in a repo's .git owned by someone else (#627).
#
# Sourced by switch-branch.sh and deploy-daemon.sh. A `git fetch` run as root
# (e.g. from the backend container before #627) leaves refs, reflogs and
# objects in .git owned by root; the next fetch as the host user then fails
# with "unable to append to .git/logs/...: Permission denied". This check
# names the exact fix instead.
#
#   check_git_ownership <repo-path>
#     returns 0 if every path under <repo-path>/.git is owned by the current
#     user; otherwise prints a "[git-ownership] ..." error with the count, a
#     sample and the exact `sudo chown -R <user>:<group> <repo>/.git` fix to
#     stderr, and returns 1.
#
#   GIT_OWNERSHIP_EXPECT_UID  test seam: uid to expect instead of `id -u`.

check_git_ownership() {
  local repo="$1"
  local git_dir="$repo/.git"
  local expect_uid="${GIT_OWNERSHIP_EXPECT_UID:-$(id -u)}"

  [ -d "$git_dir" ] || return 0

  local foreign count
  # -uid: numeric match, works even for uids with no passwd entry
  foreign=$(find "$git_dir" ! -uid "$expect_uid" 2>/dev/null || true)
  [ -z "$foreign" ] && return 0

  count=$(printf '%s\n' "$foreign" | wc -l | tr -d ' ')
  {
    echo "[git-ownership] ERROR: $count file(s) in $git_dir are not owned by $(id -un) — git fetch/checkout will fail with 'Permission denied'."
    echo "[git-ownership] First few:"
    printf '%s\n' "$foreign" | head -n 5 | sed 's/^/[git-ownership]   /'
    echo "[git-ownership] Fix: sudo chown -R $(id -un):$(id -gn) $git_dir"
  } >&2
  return 1
}
