#!/bin/sh
# scripts/lemeng/sync-or-heal.test.sh — sync-or-heal.sh 的本地单测（#3118 后续：/opt 投递发现即修）。
#
#   sh scripts/lemeng/sync-or-heal.test.sh
#
# 退出码 0 = 全过；非 0 = 有用例失败（逐条打 `ok - <名>` / `FAIL - <名>`，末尾给总数）。
# **不打网络、不碰真机**：从被测脚本里抽出真函数，`lemeng-sync.sh` 换成假工具（按场景脚本演戏），
# 探针换回 `echo`。
#
# ## 本文件钉的是哪些「静默错」
#
# ① **探针链路自己坏了 ⇒ 必须红，不许绿**。旧 job 只数输出里的 `DRIFT` 行：锁取不到
#    （`LOCK_FETCH_FAILED`，零条 DRIFT）会被算成 `drift=0` ⇒ 报 OK（2026-12-04 真机复现）。
# ② 有漂移 ⇒ **先修**（自动同步 = 把「合并后人工同步」做成默认动作），修完**必须复核**；
#    修不了 / 修完还漂 ⇒ 红。
# ③ 已自愈的那一轮要**看得见**（`healed=N: 文件名` 进 OK 行的 detail）——不许静默改了机器。
# ④ 探针投递本身失败 ⇒ 脚本退出非 0（数据面告警出口是 OO；OO 都投不进去时才轮到 job 失败兜底）。
set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
SRC="$SCRIPT_DIR/sync-or-heal.sh"
[ -f "$SRC" ] || { echo "FATAL: 找不到 $SRC" >&2; exit 2; }

PASS=0; FAILED=0
ok() { PASS=$((PASS + 1)); echo "ok - $1"; }
bad() { FAILED=$((FAILED + 1)); echo "FAIL - $1" >&2; }
check() { # check <描述> <条件命令…>
  d=$1; shift
  if "$@"; then ok "$d"; else bad "$d"; fi
}

# 从被测脚本抽真函数（抽不到 = 判红，不跳过）
extract() {
  awk -v name="$1" '$0 ~ "^"name"\\(\\) \\{" {f=1} f {print} f && /^}$/ {exit}' "$SRC"
}
for fn in verdict_of reason_of split_verdict main_sha_from_ls_remote emit heal run_main; do
  body=$(extract "$fn")
  [ -n "$body" ] || bad "抽取失败：$fn() 不存在或格式变了"
  eval "$body"
done
# 脚本里的常量不会随函数抽出来，这里按脚本里的值补上（探针名是历史行/桥冷却按字面匹配的，不能变）
CHECK=plane_sync

SHA='2cc2281c59206e9f0dfcc8289bf245180b30131b'
SHORT=$(printf %.8s "$SHA")
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT INT TERM

STATE="$ROOT/state"; SYNCED="$ROOT/synced"; UNEXPECTED="$ROOT/unexpected-sync"
printf 'clean\n' > "$STATE"
FAKE="$ROOT/fake-sync.sh"
cat > "$FAKE" <<'EOF'
#!/bin/sh
# 假 lemeng-sync.sh：$1=SHA [$2=--check]，按 $STATE 文件里的场景演戏（输出形状照真工具的契约）
mode=$(cat "$FAKE_STATE")
if [ "${2:-}" = "--check" ]; then
  case "$mode" in
    clean)      printf 'OK /x/a\nSYNC_OK 2/2\n'; exit 0 ;;
    healable)   if [ -f "$FAKE_SYNCED" ]; then printf 'OK /x/a\nSYNC_OK 2/2\n'; exit 0; fi
                printf 'DRIFT /opt/r/a.py aaa bbb\nDRIFT /opt/r/sub/b.sh ccc ddd\nSYNC_DRIFT 2 mismatched\n'; exit 1 ;;
    check_fails) printf 'LOCK_FETCH_FAILED: 取不到 deploy/data-plane.lock（重试 10 次）\n  ⇒ lock 被截断/被改，或 SHA 写错\n'; exit 1 ;;   # 必须排在 *) 前，否则永远匹配不到
    many_drift) printf 'DRIFT /opt/r/f1 a b\nDRIFT /opt/r/f2 a b\nDRIFT /opt/r/f3 a b\nDRIFT /opt/r/f4 a b\nDRIFT /opt/r/f5 a b\nDRIFT /opt/r/f6 a b\nDRIFT /opt/r/f7 a b\nDRIFT /opt/r/f8 a b\nSYNC_DRIFT 8 mismatched\n'; exit 1 ;;
    *)          printf 'DRIFT /opt/r/a.py aaa bbb\nSYNC_DRIFT 1 mismatched\n'; exit 1 ;;
  esac
else
  case "$mode" in
    clean)      : > "$FAKE_UNEXPECTED"; printf 'SYNC_OK 2/2\n'; exit 0 ;;
    healable)   : > "$FAKE_SYNCED"; printf '# lock OK\nSYNC_OK 2/2\n'; exit 0 ;;
    sync_fails) printf 'curl: (7) Failed to connect\n'; exit 1 ;;
    sync_fetch_fails) printf 'FETCH_FAILED: dbt/models/lemeng/fct_x.sql（取件并 sha256 断言，重试 10 次仍不符）\n  ⇒ 跨境断流或代理不通\n'; exit 1 ;;
    many_drift) printf 'FETCH_FAILED: dbt/models/lemeng/fct_x.sql（取件并 sha256 断言，重试 10 次仍不符）\n  ⇒ 跨境断流或代理不通\n'; exit 1 ;;
    still_drift) printf 'SYNC_OK 2/2\n'; exit 0 ;;
    *)          printf '?\n'; exit 1 ;;
  esac
fi
EOF
chmod 755 "$FAKE"
export FAKE_STATE="$STATE" FAKE_SYNCED="$SYNCED" FAKE_UNEXPECTED="$UNEXPECTED"
SYNC_TOOL="$FAKE"
EMIT_OUT="$ROOT/emitted.txt"

set_mode() { printf '%s\n' "$1" > "$STATE"; rm -f "$SYNCED" "$UNEXPECTED"; : > "$EMIT_OUT"; }
# 假探针：把 `plane_sync <verdict> <detail>` 整行追加到文件（真探针是 /opt/lemeng-emit-probe.py → OO）
FAKE_EMIT="$ROOT/fake-emit.sh"
cat > "$FAKE_EMIT" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_EMIT_OUT"
EOF
chmod 755 "$FAKE_EMIT"
export FAKE_EMIT_OUT="$EMIT_OUT"
run_heal() { EMIT_CMD="$FAKE_EMIT" heal "$SHA"; }

# 假「解析 main SHA」：真脚本的 main_sha 会打网络（git ls-remote / GitHub API），这里换成读文件。
FAKE_SHA_CMD="$ROOT/fake-sha.sh"
cat > "$FAKE_SHA_CMD" <<'EOF'
#!/bin/sh
printf '%s\n' "$FAKE_SHA"
EOF
chmod 755 "$FAKE_SHA_CMD"
export FAKE_SHA="$SHA"
run_main_fake() { ( SYNC_TOOL="$FAKE" EMIT_CMD="$FAKE_EMIT" SHA_CMD="$FAKE_SHA_CMD" run_main ); }

# ── ① verdict_of：把 lemeng-sync 的输出提炼成结论 ────────────────────────────────
check "verdict_of：SYNC_OK ⇒ ok 0" sh -c '[ "$1" = "ok 0 " ]' _ "$(printf 'OK /x/a\n# extra 0\nSYNC_OK 2/2\n' | verdict_of)"
check "verdict_of：DRIFT 两行 ⇒ drift 2 + 两个文件名（按出现顺序）" \
  sh -c '[ "$1" = "drift 2 a.py b.sh" ]' _ "$(printf 'OK /x/c\nDRIFT /opt/r/a.py aaa bbb\nDRIFT /opt/r/sub/b.sh ccc ddd\nSYNC_DRIFT 2 mismatched\n' | verdict_of)"
check "verdict_of：只有失败字面量（零条 DRIFT）⇒ failed —— 旧 job 会把它算成 drift=0 报 OK" \
  sh -c '[ "$1" = "failed 0 " ]' _ "$(printf 'LOCK_FETCH_FAILED: 取不到 lock\n' | verdict_of)"
check "verdict_of：空输出 ⇒ failed（不猜）" sh -c '[ "$1" = "failed 0 " ]' _ "$(printf '' | verdict_of)"

# ── ①' reason_of：detail 只留 200 字 ⇒ 原因必须在最前、且取对行 ──────────────────
# 真工具的失败形态是「失败字面量 + ⇒ 提示行」，末行是提示 ⇒ 取 tail -1 会把原因丢掉。
check "reason_of：多行失败取失败字面量，不取末行提示" \
  sh -c '[ "$1" = "LOCK_FETCH_FAILED: 取不到 deploy/data-plane.lock，或取到的 lock 首行自校验对不上（重试 10 次）" ]' _ \
  "$(printf 'LOCK_FETCH_FAILED: 取不到 deploy/data-plane.lock，或取到的 lock 首行自校验对不上（重试 10 次）\n  ⇒ lock 被截断/被改，或 SHA 写错。**不要跳过这一步**\n' | reason_of)"
check "reason_of：字面量不在首行（前面还有进度行）也认得出来" \
  sh -c '[ "$1" = "FETCH_FAILED: dbt/models/lemeng/fct_x.sql（取件并 sha256 断言，重试 10 次仍不符）" ]' _ \
  "$(printf '# target abc\n# lock OK\nOK /x/a\nFETCH_FAILED: dbt/models/lemeng/fct_x.sql（取件并 sha256 断言，重试 10 次仍不符）\n' | reason_of)"
check "reason_of：没有字面量 ⇒ 最后一条非空行（新失败形态不许报空原因）" \
  sh -c '[ "$1" = "curl: (7) Failed to connect" ]' _ \
  "$(printf '# target abc\ncurl: (7) Failed to connect\n\n' | reason_of)"
check "reason_of：空输出 ⇒ 空" sh -c '[ -z "$1" ]' _ "$(printf '' | reason_of)"

# ── ①" split_verdict：拆行不靠 `set --`（不许 glob 展开、不许多吃空格） ────────────
split_verdict 'drift 2 a.py b.sh'
check "split_verdict：三段落位" \
  sh -c '[ "$1|$2|$3" = "drift|2|a.py b.sh" ]' _ "$_verdict" "$_n" "$_files"
split_verdict 'ok 0 '
check "split_verdict：无文件时 _files 为空（不是空格）" \
  sh -c '[ "$1|$2|$3" = "ok|0|" ]' _ "$_verdict" "$_n" "$_files"
# 文件名里的 `*` 若走 `set -- $(…)` 会被展开成当前目录的文件列表
split_verdict 'drift 1 a*b.py'
check "split_verdict：文件名含 * 不被 glob 展开" \
  sh -c '[ "$1" = "a*b.py" ]' _ "$_files"

# ── ② main_sha_from_ls_remote：只认 main 的完整 40 位 ─────────────────────────────
check "ls-remote：main 的完整 SHA" sh -c '[ "$1" = "$2" ]' _ "$(printf '%s\trefs/heads/main\n' "$SHA" | main_sha_from_ls_remote)" "$SHA"
check "ls-remote：带 ^{} 的 peeled 行 / 别的引用 / 短 SHA 一律不认" sh -c '[ -z "$1" ]' _ "$(printf '%s\trefs/heads/dev\nabc123\trefs/heads/main\n' "$SHA" | main_sha_from_ls_remote)"

# ── ③ heal：五种场景 ───────────────────────────────────────────────────────────
set_mode clean; run_heal; rc=$?
check "无漂移：OK 心跳 + 退出 0" test "$rc" = 0
check "无漂移：detail = rev=<短SHA> drift=0" grep -qxF "plane_sync OK rev=$SHORT drift=0" "$EMIT_OUT"
check "无漂移：**不**触发同步（--check 只比不写）" test ! -e "$UNEXPECTED"

set_mode healable; run_heal; rc=$?
check "有漂移且可修：先同步、后复核 ⇒ OK + 退出 0" test "$rc" = 0
check "有漂移且可修：确实执行了同步" test -e "$SYNCED"
check "有漂移且可修：自愈可见（healed=2 + 文件名）" \
  grep -qxF "plane_sync OK rev=$SHORT drift=0 healed=2: a.py b.sh" "$EMIT_OUT"

set_mode sync_fails; run_heal; rc=$?
check "同步失败 ⇒ ERR + 退出 1" test "$rc" = 1
check "同步失败：detail 带原因尾行（给排障用）" \
  grep -qxF "plane_sync ERR 同步失败 rc=1 drift=1: curl: (7) Failed to connect 文件: a.py" "$EMIT_OUT"

# 真机失败形态（字面量 + ⇒ 提示行）：原因必须取字面量那一行，且排在文件清单**前**
# （探针 detail 只留 200 字，原因在后会被截掉）。
set_mode sync_fetch_fails; run_heal; rc=$?
check "同步失败（真形态）：detail 取失败字面量、不取 ⇒ 提示行" \
  grep -qxF "plane_sync ERR 同步失败 rc=1 drift=1: FETCH_FAILED: dbt/models/lemeng/fct_x.sql（取件并 sha256 断言，重试 10 次仍不符） 文件: a.py" "$EMIT_OUT"

set_mode many_drift; run_heal; rc=$?
check "★ 漂移多时原因仍在前 120 字内（detail 截断不许截掉原因）" \
  sh -c 'grep -q "^plane_sync ERR 同步失败 rc=1 drift=8: FETCH_FAILED:" "$1"' _ "$EMIT_OUT"

set_mode still_drift; run_heal; rc=$?
check "同步「成功」但复核仍漂移 ⇒ ERR + 退出 1（复核不能省）" test "$rc" = 1
check "复核仍漂移：detail 带复核结论" grep -qxF "plane_sync ERR 复核后仍漂移 rc=1: SYNC_DRIFT 1 mismatched 文件: a.py" "$EMIT_OUT"

set_mode check_fails; run_heal; rc=$?
check "★ check 自己失败（零条 DRIFT）⇒ ERR + 退出 1，不是 OK" test "$rc" = 1
check "★ check 失败：detail 点名「没给出结论」+ 失败字面量（不是 ⇒ 提示行）" \
  grep -qxF "plane_sync ERR check 没给出结论 rc=1: LOCK_FETCH_FAILED: 取不到 deploy/data-plane.lock（重试 10 次）" "$EMIT_OUT"
check "★ check 失败：没执行同步（基准都没有，不许往下走）" test ! -e "$SYNCED"

# ── ④ 分层告警的落点：红由探针承载；只有探针投不出去才让 job 失败 ───────────────
set_mode clean
rc=0; EMIT_CMD=false heal "$SHA" || rc=$?
check "heal：探针投不出去 ⇒ 返回 2（与「红」可辨）" test "$rc" = 2

set_mode clean
run_main_fake; rc=$?
check "run_main：无漂移 ⇒ 退出 0" test "$rc" = 0

set_mode sync_fails
run_main_fake; rc=$?
check "run_main：红但探针已投 ⇒ 退出 0（数据面告警单出口是 OO，不拿 job 失败再喊）" test "$rc" = 0
check "run_main：红的那一行确实投了" grep -q '^plane_sync ERR 同步失败' "$EMIT_OUT"

set_mode clean
( SYNC_TOOL="$FAKE" EMIT_CMD=false SHA_CMD="$FAKE_SHA_CMD" run_main ); rc=$?
check "run_main：探针投不出去 ⇒ 退出 1（job 失败兜底）" test "$rc" = 1

set_mode clean
( SYNC_TOOL="$FAKE" EMIT_CMD="$FAKE_EMIT" SHA_CMD=true run_main ); rc=$?
check "run_main：取不到 main SHA ⇒ ERR（不猜、不拿旧 SHA 硬跑）" \
  grep -qxF "plane_sync ERR 取不到 main SHA（git ls-remote 与 GitHub API 都失败）" "$EMIT_OUT"
check "run_main：取不到 main SHA ⇒ 退出 0（红已由探针承载）" test "$rc" = 0
check "run_main：取不到 main SHA ⇒ 没碰 /opt" test ! -e "$UNEXPECTED"

echo
echo "sync-or-heal.test.sh: pass=$PASS fail=$FAILED"
[ "$FAILED" = 0 ]
