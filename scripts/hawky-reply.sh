#!/usr/bin/env bash
# Post one reply to one Hawky review comment on KontextMachine/zelkova.
#
# Usage: scripts/hawky-reply.sh <pr> <comment-id> <body-file>
#
# The script refuses a comment that Hawky did not write. It refuses a body that
# does not start with "@hawky ignore" followed by evidence text. It prints the
# ID of the new reply. The Claude Code settings allow this script and no other
# `gh api` command, so an agent in auto mode can reply to a Hawky finding.
set -euo pipefail

readonly REPO="KontextMachine/zelkova"
readonly HAWKY_LOGIN="github-actions[bot]"
readonly PREFIX="@hawky ignore"

fail() {
  echo "hawky-reply: $*" >&2
  exit 1
}

[ "$#" -eq 3 ] || fail "usage: scripts/hawky-reply.sh <pr> <comment-id> <body-file>"
pr="$1"
comment="$2"
body_file="$3"

[[ "$pr" =~ ^[0-9]+$ ]] || fail "the pull-request number must be digits only: $pr"
[[ "$comment" =~ ^[0-9]+$ ]] || fail "the comment ID must be digits only: $comment"
[ -f "$body_file" ] || fail "the body file does not exist: $body_file"

body="$(cat "$body_file")"
[[ "$body" == "$PREFIX"* ]] || fail "the body must start with \"$PREFIX\""
evidence="${body#"$PREFIX"}"
evidence="${evidence//[[:space:]]/}"
[ -n "$evidence" ] || fail "the body must give evidence after \"$PREFIX\""

# Read the comment. GitHub answers 404 if the comment does not exist.
# Each field must be non-empty: `read` treats a tab as white space, so it joins
# two tabs into one and moves the fields after an empty field.
info="$(gh api "repos/$REPO/pulls/comments/$comment" \
  --jq '[.user.login, (.pull_request_url | split("/") | last), (.in_reply_to_id // 0), (.body | contains("<!-- hawky:v1:finding:"))] | @tsv')" \
  || fail "cannot read comment $comment"
IFS=$'\t' read -r login comment_pr reply_to has_marker <<<"$info"

[ "$comment_pr" = "$pr" ] || fail "comment $comment is on pull request #$comment_pr, not #$pr"
[ "$login" = "$HAWKY_LOGIN" ] || fail "comment $comment is by $login, not by Hawky"
[ "$has_marker" = "true" ] || fail "comment $comment is not a Hawky finding"
[ "$reply_to" = "0" ] || fail "comment $comment is a reply; give the ID of the first comment of the thread"

gh api -X POST "repos/$REPO/pulls/$pr/comments/$comment/replies" \
  -F "body=@$body_file" --jq .id
