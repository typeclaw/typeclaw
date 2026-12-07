#!/usr/bin/env bash
# Runs two full `bun test --parallel` suites at once (the CI flake guard). A
# suite still running after FLAKE_GUARD_LIMIT_SECONDS is a hang: the process
# tree, where each test worker is stuck, and the tests the hung suite never
# reported are printed before both suites are killed, so the job log names the
# stuck test instead of timing out blind.
set -u

limit=${FLAKE_GUARD_LIMIT_SECONDS:-1500}
suites=(a b)
pids=()
for suite in "${suites[@]}"; do
  # Own session per suite, so a hang can be killed with every descendant.
  setsid bun test --parallel --timeout 60000 >"/tmp/flake-$suite.log" 2>&1 &
  pids+=($!)
done

running() {
  for pid in "${pids[@]}"; do
    kill -0 "$pid" 2>/dev/null && return 0
  done
  return 1
}

deadline=$((SECONDS + limit))
while running && [ "$SECONDS" -lt "$deadline" ]; do sleep 5; done

hung=0
if running; then
  hung=1
  echo "::error::flake guard: a suite was still running after ${limit}s"
  echo '===== process tree ====='
  ps -eo pid,ppid,etimes,stat,args --forest | grep -v ' \[.*\]$'
  # A worker spinning in native code (Bun's spawnSync spin, oven-sh/bun#34069) prints nothing,
  # so record its thread states, syscalls, and stacks.
  # Bounded as a whole, so the summary and cleanup keep their share of the job's 10-minute margin.
  diagnostics_end=$((SECONDS + 300))
  for worker in $(pgrep -f -- '--test-worker'); do
    if [ "$SECONDS" -ge "$diagnostics_end" ]; then
      echo "===== diagnostics budget spent; skipping worker $worker ====="
      continue
    fi
    echo "===== worker $worker threads ====="
    for task in /proc/"$worker"/task/*; do
      echo "$(cat "$task/comm") $(cut -d' ' -f3 "$task/stat") wchan=$(cat "$task/wchan" 2>/dev/null)"
    done
    # Hard-killed at short deadlines, so several hung workers still leave time for the summary and cleanup.
    if command -v strace >/dev/null; then
      echo "===== worker $worker syscalls (3s) ====="
      sudo -n timeout -s KILL 3 strace -f -tt -p "$worker" 2>&1 | head -60
    fi
    if command -v gdb >/dev/null; then
      echo "===== worker $worker stacks ====="
      sudo -n timeout -s KILL 20 gdb -p "$worker" -batch -ex 'thread apply all bt 25' 2>&1 | grep -E '^(Thread|#)' | head -200
    fi
  done
  # Both suites run the same tests, so what a finished suite reported and a hung one did not is
  # the stuck worker's test and the ones queued behind it. Each result is keyed by the file header above it
  # (`::group::<file>:` on Actions), with status and timing stripped.
  results() {
    awk '/\.test\.tsx?:$/ { file = $0; sub(/^::group::/, "", file); next }
      /^\((pass|fail|skip|todo)\) / { name = $0; sub(/^\([a-z]+\) /, "", name); sub(/ \[[0-9.]+m?s\]$/, "", name); print file " " name }' \
      "/tmp/flake-$1.log" | sort -u
  }
  for suite in "${suites[@]}"; do
    for other in "${suites[@]}"; do
      [ "$other" = "$suite" ] && continue
      echo "===== suite $suite: tests suite $other reported that suite $suite has not ====="
      comm -13 <(results "$suite") <(results "$other") | head -50
    done
  done
  # Bun puts each worker in its own process group, so the whole session goes, workers' children included.
  for pid in "${pids[@]}"; do pkill -KILL -s "$pid" 2>/dev/null; done
fi

rc=$hung
for pid in "${pids[@]}"; do wait "$pid" || rc=1; done
for suite in "${suites[@]}"; do
  # Bun prints a failure's assertion and stack above its `(fail)` line; the tail only has the summary.
  echo "===== suite $suite failures ====="
  grep -B 40 -E '^\(fail\)' "/tmp/flake-$suite.log" | head -600
  echo "===== suite $suite tail ====="
  tail -40 "/tmp/flake-$suite.log"
done
exit "$rc"
