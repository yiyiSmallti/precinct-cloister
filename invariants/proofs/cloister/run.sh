#!/usr/bin/env bash
# 运行 cloister 区域的全部形式化检查。用法：bash invariants/proofs/cloister/run.sh
# 依赖：java + /home/user/tools/tla2tools.jar（或 TLA2TOOLS 指向 tla2tools.jar）、python3 + z3-solver。
# 每个 TLC 配置后面写着期望结果：pass = 不变量成立；violate = 期望找到反例（对应代码里的反例）。
set -u
cd "$(dirname "$0")"
JAR=${TLA2TOOLS:-/home/user/tools/tla2tools.jar}
META=$(mktemp -d)
trap 'rm -rf "$META"' EXIT
fail=0
tlc() { # spec cfg expect
  local out; out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers 4 -deadlock -metadir "$META/$2" -config "$2" "$1" 2>&1)
  rm -f "${1%.tla}"_TTrace_*.tla "${1%.tla}"_TTrace_*.bin
  local got=other
  grep -q "No error has been found" <<<"$out" && got=pass
  grep -q "is violated" <<<"$out" && got=violate
  local what; what=$(grep -o "Invariant [A-Za-z]* is violated" <<<"$out" | head -1)
  printf '%-8s %-28s 期望 %-8s %s\n' "$([ "$got" = "$3" ] && echo OK || echo MISMATCH)" "$2" "$3" "$what"
  [ "$got" = "$3" ] || { fail=1; echo "$out" | tail -30; }
}
tlc SyncLease.tla SyncLease_safe.cfg pass          # 栅栏/单写者/代数单调（无清除、单个续约槽）
tlc SyncLease.tla SyncLease_purge.cfg violate      # GenStrictlyIncreasing：DELETE /v1/sync/bot 后代数重置（CEX-S1）
tlc SyncLease.tla SyncLease_renew.cfg violate      # RenewMonotone：并发续约回拨到期时间（CEX-S2）
tlc SyncLease.tla SyncLease_fixed.cfg pass         # 修复后（清除置 released、续约取锁后时钟且不缩短）：全部成立
tlc OrchLifecycle.tla OrchLifecycle_orig.cfg violate    # QuietWhenStopped：停下后仍有进度（CEX-O1）
tlc OrchLifecycle.tla OrchLifecycle_wd.cfg violate      # WatchdogJudgesOwnRun：恢复窗口误判（CEX-W1）
tlc OrchLifecycle.tla OrchLifecycle_wdonly.cfg violate  # 只修 watchdog 不够：旧运行的迟到进度仍会被算到新运行
tlc OrchLifecycle.tla OrchLifecycle_fixed.cfg pass      # 两处都修（pump 检查运行、watchdog 只看本段运行）后全部成立
tlc OrchLifecycle.tla OrchLifecycle_impl.cfg pass       # 代码里的修复（pump 栅栏 + watchdog 遇结束事件不判）：全部成立
tlc OrchLifecycle.tla OrchLifecycle_implwd.cfg violate  # 只有代码里的 watchdog 修复、pump 不修：仍违反（两处必须一起上线）
python3 -I z3_proofs.py || fail=1
exit $fail
