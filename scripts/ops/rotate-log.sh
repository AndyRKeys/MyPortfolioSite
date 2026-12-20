#!/usr/bin/env bash
# rotate-log.sh — size-based log rotation without root or logrotate (#559).
#
# Source it for the rotate_log function, or run it directly:
#   bash scripts/ops/rotate-log.sh <file> [<file> ...]
#
#   ROTATE_MAX_BYTES  rotate when the file is larger than this (default 5 MiB)
#   ROTATE_KEEP       old copies to keep (default 5)
#
# Layout after rotation:  file  (new, empty)
#                         file.1      newest old copy, left UNcompressed so the
#                                     admin deploy-history view can read it
#                         file.2.gz … file.<KEEP>.gz
#
# Rename-based (not copytruncate): a process still writing to the old file
# keeps writing into file.1, and nothing is lost. Readers that follow the path
# (the backend's tailLogFile) detect the swap and start the new file from 0.
#
# Always prints exactly one "[log-rotate] …" line per file saying what it did.

rotate_log() {
  local file="$1"
  local max="${2:-${ROTATE_MAX_BYTES:-5242880}}"
  local keep="${3:-${ROTATE_KEEP:-5}}"

  if [ ! -f "$file" ]; then
    echo "[log-rotate] skip file=$file reason=missing"
    return 0
  fi

  local size
  size=$(wc -c < "$file" | tr -d ' ')
  if [ "$size" -le "$max" ]; then
    echo "[log-rotate] skip file=$file size=$size max=$max reason=under-threshold"
    return 0
  fi

  if [ "$keep" -lt 1 ]; then
    : > "$file"
    echo "[log-rotate] truncated file=$file size=$size keep=0"
    return 0
  fi

  # Drop the oldest, shift .N.gz → .N+1.gz, compress .1 → .2.gz, move live → .1
  local i
  rm -f "$file.$keep.gz" "$file.$keep"
  for (( i = keep - 1; i >= 2; i-- )); do
    [ -f "$file.$i.gz" ] && mv -f "$file.$i.gz" "$file.$((i + 1)).gz"
  done
  if [ -f "$file.1" ]; then
    if [ "$keep" -ge 2 ]; then
      gzip -c "$file.1" > "$file.2.gz" && rm -f "$file.1"
    else
      rm -f "$file.1"
    fi
  fi
  mv -f "$file" "$file.1"
  : > "$file"
  echo "[log-rotate] rotated file=$file size=$size max=$max keep=$keep → $file.1"
}

# Executed directly (not sourced): rotate each argument.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  if [ "$#" -eq 0 ]; then
    echo "usage: $0 <file> [<file> ...]" >&2
    exit 2
  fi
  rc=0
  for f in "$@"; do
    rotate_log "$f" || { echo "[log-rotate] ERROR file=$f" >&2; rc=1; }
  done
  exit "$rc"
fi
