#!/usr/bin/env bash
# The spec's fixture suites (spec/README.md), in one place for both workflows: spec-tests.yml on a
# push or pull request, and fork-sync-release.yml after it merged upstream, so the merged code that
# is signed and published is the code that was tested.
#
#   bash scripts/run_spec.sh        (stops at the first failing suite)
#
# The two suites on the real analyser take most of the time (one thread each), so they run beside the
# others; their output comes at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
step() { echo; echo "== $*"; }

logs=$(mktemp -d)
node scripts/analysis_cases.mjs > "$logs/analysis" 2>&1 & analysis=$!
node scripts/worker_source_tests.mjs > "$logs/worker" 2>&1 & worker=$!
trap 'kill $analysis $worker 2> /dev/null || true; rm -rf "$logs"' EXIT
finish() { local code=0; wait "$1" || code=$?; cat "$2"; return $code; }   # its output, and its result

step "Automix planner against the golden plans";  node scripts/automix_fixtures.mjs
step "Automix planner unit tests";                node --test scripts/test_automix_plan.mjs
step "The blend search (real pairs)";              node scripts/blend_search_tests.mjs
step "Automix engine (the cross-check of 2026-11-26)"; node --test scripts/automix_engine_audit_tests.mjs
step "Features together (audit 2026-12-22)"; node --test scripts/combination_tests.mjs
step "YouTube app clients (Morphe's way)"; node --test scripts/yt_clients_tests.mjs
step "Transition editor (presets, lanes, window positions)"; node scripts/editor_cases.mjs
step "Apple's analysis (offset check, mapping)";  node scripts/apple_analysis_tests.mjs
step "Best Mix (pair costs, the search, the planner check)"; node scripts/best_mix_tests.mjs
step "Addon matcher";                            node scripts/addon_matcher_fixtures.mjs --matcher src/addons/track-matcher.js
step "Addon pick rules and client readings";      node scripts/addon_pick_tests.mjs
step "Addon offset fit and level";                node scripts/addon_offset_fixtures.mjs
step "Addon client, store and page"
node scripts/addon_client_tests.mjs
node scripts/addon_store_tests.mjs
node scripts/addon_file_cache_tests.mjs
node scripts/addon_stream_tests.mjs
node scripts/addon_page_tests.mjs
step "Canvas"
node scripts/video_canvas_tests.mjs
node scripts/canvas_spotify_tests.mjs
node scripts/canvas_cases_tests.mjs
step "Lyrics";                                    node scripts/lyrics_cases_tests.mjs
step "Upstream merge script";                     "$(command -v python3 || command -v python)" scripts/merge_upstream_tests.py
step "Analysis, synthetic songs on the real analyser"; finish $analysis "$logs/analysis"
step "The analysis worker's source against the shipped worker"; finish $worker "$logs/worker"
