#!/usr/bin/env bash
# Runs `/code-review` on the cases of cases.yaml and scores what it catches. A stand-in for
# `claude code-review eval run`, which reads the same cases.yaml but is a beta this account
# does not have yet. Every review and every grading is a paid model run.
#
#   .claude/code-review/eval/run.sh <run-name> [case ...]
#
# LEVEL: review level (default high). SPLIT: visible (default), test or all; ignored when cases
# are named. JOBS: reviews at once (default 3). Each change is reviewed in a throwaway repository
# that holds only its base and head, with the root REVIEW.md, when there is one, committed on the
# base, so the rules under test are read but are not part of the diff.
set -euo pipefail

EVAL_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(git -C "$EVAL_DIR" rev-parse --show-toplevel)
OBJECTS="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/objects"
LEVEL=${LEVEL:-high}
SPLIT=${SPLIT:-visible}
JOBS=${JOBS:-3}

# One line per case: name, base, head, split, and 1 when it expects findings, 0 for a healthy PR.
# Reads only the layout cases.yaml is written in: two-space list items, four-space keys.
cases() {
  awk '
    function flush() { if (n != "") print n "\t" b "\t" h "\t" s "\t" e }
    /^  - name:/ { flush(); n = $3; b = h = ""; s = "visible"; e = 1 }
    /^    base:/ { b = $2 }
    /^    head:/ { h = $2 }
    /^    split:/ { s = $2 }
    /^    expected_findings: \[\]/ { e = 0 }
    END { flush() }
  ' "$EVAL_DIR/cases.yaml"
}

case_block() {
  awk -v n="  - name: $1" '$0 == n { on = 1; print; next } on && /^  - name:/ { exit } on' \
    "$EVAL_DIR/cases.yaml"
}

GRADE_SCHEMA='{"type":"object","required":["expected"],"properties":{"expected":{"type":"array","items":{"type":"object","required":["index","verdict","comments","why"],"properties":{"index":{"type":"integer"},"verdict":{"enum":["caught","nit_only","missed"]},"comments":{"type":"array","items":{"type":"integer"}},"why":{"type":"string"}}}}}}'

grade() {
  local block=$1 findings=$2
  claude -p --model opus --tools "" --permission-mode dontAsk --no-session-persistence \
    --output-format json --json-schema "$GRADE_SCHEMA" "$(cat <<EOF
You grade one code review against the defects that later fixes proved were in the change it
reviewed. Grade only by meaning; do not judge whether the defect is real.

Expected findings (YAML; index them from 0 in order):
$block

Review comments (JSON; index them from 0 in order):
$findings

For each expected finding decide:
- caught: a comment with severity "important" describes the same defect: the same faulty code or
  missing check and the same wrong outcome, even if worded differently, placed at another line of
  the same code path, or proposing another fix.
- nit_only: only comments with another severity describe it.
- missed: no comment describes it. A comment on another problem in the same lines does not match.
List the indices of the matching comments and say why in one English sentence.
EOF
)" | jq '.structured_output'
}

review_case() {
  local run=$1 name=$2 base head split buggy out
  IFS=$'\t' read -r _ base head split buggy < <(cases | awk -F'\t' -v n="$name" '$1 == n') || true
  if [ -z "${base:-}" ]; then echo "$name: no such case" >&2; return 1; fi
  if [ "$(git -C "$ROOT" rev-parse "$head^")" != "$(git -C "$ROOT" rev-parse "$base")" ]; then
    echo "$name: base must be the parent of head" >&2
    return 1
  fi
  out="$EVAL_DIR/runs/$run/$name"
  mkdir -p "$out"
  repo=$(mktemp -d "${TMPDIR:-/tmp}/bounda-review-eval.XXXXXX")
  trap 'rm -rf "$repo"' EXIT

  git -C "$repo" init -q -b main
  echo "$OBJECTS" >"$repo/.git/objects/info/alternates"
  git -C "$repo" update-ref refs/heads/main "$base"
  git -C "$repo" checkout -q -f main
  if [ -f "$ROOT/REVIEW.md" ]; then
    cp "$ROOT/REVIEW.md" "$repo/REVIEW.md"
    git -C "$repo" add REVIEW.md
    git -C "$repo" commit -q -m "chore: add the review rules under test"
  fi
  git -C "$repo" checkout -q -b change
  git -C "$repo" cherry-pick "$head" >/dev/null
  git -C "$repo" remote add origin "$repo"
  git -C "$repo" update-ref refs/remotes/origin/main main

  (cd "$repo" && claude -p "/code-review $LEVEL change" --output-format stream-json --verbose \
    --permission-mode dontAsk --allowedTools Read Grep Glob Agent "Bash(git *)" "Bash(cd *)" \
    "Bash(cat *)" "Bash(head *)" "Bash(tail *)" "Bash(ls *)" "Bash(wc *)" "Bash(grep *)" "Bash(rg *)" \
    --disallowedTools Edit Write NotebookEdit --no-session-persistence --max-budget-usd 25) \
    >"$out/review.jsonl"
  rm -f "$out/score.json"
  if ! jq -se '[.[] | select(.type == "assistant") | .message.content[]
          | select(.type == "tool_use" and .name == "ReportFindings") | .input.findings] | last' \
    "$out/review.jsonl" >"$out/findings.json"; then
    echo "$name: the review reported nothing; see $out/review.jsonl" >&2
    return 1
  fi

  if [ "$buggy" = 1 ]; then
    grade "$(case_block "$name")" "$(cat "$out/findings.json")" >"$out/grade.json"
    if ! jq -e --argjson n "$(case_block "$name" | grep -c '^      - file:')" \
      '.expected | length == $n' "$out/grade.json" >/dev/null; then
      echo "$name: the grading failed; see $out/grade.json" >&2
      return 1
    fi
  fi
  jq -n --arg name "$name" --arg split "$split" --argjson buggy "$buggy" \
    --slurpfile f "$out/findings.json" --slurpfile r <(jq -c 'select(.type == "result")' "$out/review.jsonl") \
    --slurpfile g <(if [ -f "$out/grade.json" ]; then cat "$out/grade.json"; else echo null; fi) \
    '{name: $name, split: $split, buggy: ($buggy == 1),
      important: ([$f[0][] | select(.severity == "important")] | length),
      verdicts: ([($g[0] // {expected: []}).expected[].verdict]),
      cost_usd: ($r[0].total_cost_usd // null)}' >"$out/score.json"
  echo "$name: $(jq -c '{verdicts, important, cost_usd}' "$out/score.json")"
}

summarize() {
  jq -s '
    def recall(xs): (xs | map(.verdicts[]) ) as $v
      | {caught: ($v | map(select(. == "caught")) | length),
         nit_only: ($v | map(select(. == "nit_only")) | length), expected: ($v | length)};
    def noise(xs): (xs | map(select(.buggy | not))) as $h
      | {important_comments: ($h | map(.important) | add // 0), healthy_reviews: ($h | length)};
    {cases: length, cost_usd: (map(.cost_usd // 0) | add),
     visible: {recall: recall(map(select(.split == "visible" and .buggy))),
               noise: noise(map(select(.split == "visible")))},
     test: {recall: recall(map(select(.split == "test" and .buggy))),
            noise: noise(map(select(.split == "test")))}}
  ' "$EVAL_DIR/runs/$1"/*/score.json | tee "$EVAL_DIR/runs/$1/summary.json"
}

if [ "${1:-}" = --case ]; then
  review_case "$2" "$3"
  exit
fi
run=${1:?usage: run.sh <run-name> [case ...]}
shift
if [ $# -gt 0 ]; then
  printf '%s\n' "$@"
else
  cases | awk -F'\t' -v s="$SPLIT" 's == "all" || $4 == s { print $1 }'
fi | xargs -P "$JOBS" -I{} "$0" --case "$run" {} || echo "Some cases failed; the summary leaves them out." >&2
summarize "$run"
