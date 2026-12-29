#!/usr/bin/env bash
# The test suites, in one place for both workflows: tests.yml on a push or pull request, and
# fork-sync-release.yml after it merged upstream, so the merged code that is signed and published
# is the code that was tested. They need nothing but this repo.
#
#   bash scripts/run_tests.sh        (stops at the first failing suite)
#
# The suite on the real analyser takes most of the time, so it runs beside the others; its output
# comes at the end. WORKER_TESTS=no leaves it out.
set -euo pipefail
cd "$(dirname "$0")/.."
step() { echo; echo "== $*"; }

log=$(mktemp); worker=
[ "${WORKER_TESTS:-}" = no ] || { node scripts/worker_source_tests.mjs > "$log" 2>&1 & worker=$!; }
trap 'if [ -n "$worker" ]; then kill $worker 2> /dev/null || true; fi; rm -f "$log"' EXIT

step "Features together";                 node --test scripts/combination_tests.mjs
step "The planner's upkeep";                 node --test scripts/planner_tests.mjs
step "Mixes with split parts";              node --test scripts/split_parts_tests.mjs
step "Songs whose beats don't match";       node --test scripts/unmatched_change_tests.mjs
step "The audio a mix reads";            node --test scripts/mix_audio_tests.mjs
step "The Automix overview";             node --test scripts/overview_tests.mjs
step "YouTube app clients";               node --test scripts/yt_clients_tests.mjs
step "Addon offset fit and level";        node scripts/addon_offset_fixtures.mjs
step "Addon client, store and page"
node scripts/addon_client_tests.mjs
node scripts/addon_store_tests.mjs
node scripts/addon_file_cache_tests.mjs
node scripts/addon_stream_tests.mjs
node scripts/addon_page_tests.mjs
step "Canvas"
node scripts/video_canvas_tests.mjs
node scripts/video_canvas_page_tests.mjs
node scripts/canvas_spotify_tests.mjs
step "Spotify transfer"; node --test scripts/spotify_transfer_tests.mjs
step "Lyrics lookups and refused likes"; node --test scripts/lyrics_lookup_tests.mjs
step "Background lookups"; node --test scripts/background_lookup_tests.mjs
step "Names and lyrics in other scripts"; node --test scripts/other_scripts_tests.mjs
step "Upstream merge script";             "$(command -v python3 || command -v python)" scripts/merge_upstream_tests.py
if [ -n "$worker" ]; then
  step "The analysis worker's source against the shipped worker"
  code=0; wait "$worker" || code=$?; worker=; cat "$log"; exit $code
fi
