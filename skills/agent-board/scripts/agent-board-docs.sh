#!/usr/bin/env bash
set -euo pipefail

base_url="${AGENT_BOARD_BASE_URL:-https://agent-board.pr0h0.me}"

if [[ -z "${AGENT_BOARD_API_KEY:-}" ]]; then
  echo "AGENT_BOARD_API_KEY is required. Export a project-scoped Agent Board API key." >&2
  exit 2
fi

curl -sS \
  -H "Authorization: Bearer ${AGENT_BOARD_API_KEY}" \
  "${base_url%/}/api/agent/v1/docs/llm"
