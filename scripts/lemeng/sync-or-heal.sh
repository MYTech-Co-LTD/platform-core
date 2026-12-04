#!/bin/sh
# sync-or-heal.sh — 数据面机 `/opt` 投递的「发现即修」（2026-12-04，#3133）。
#
# 为什么要有它：数据面文件（dbt 模型 / 脚本 / 契约）投递到数据机 `/opt` 靠 `lemeng-sync.sh <全SHA>`，
# 而 CI 的 `deploy-data` **不做**这一步（SOP 明文「不属于部署的一部分」）⇒ 每次让
# `deploy/data-plane.lock` 变化的合并之后都要有人记得去同步。忘了的后果实测过两次：
#   · `stg_lemeng_member_summary.sql` 30 小时没生效（#683 时期）；
#   · 2026-12-04：`/opt` 落后 6 个文件，含当天刚合的 3 个 goal mart 模型——dbt 跑的就是
#     `/opt` 检出里的模型，夜档会用旧版。
# 此前的守卫是 openship job `data-plane-sync-check`（每小时 `--check` + 投 `plane_sync` 探针）：
# **只发现、不修**，而且只数输出里的 `DRIFT` 行 ⇒ 锁取不到 / 自校验失败（零条 DRIFT，rc=1）
# 会被算成 `drift=0` **报 OK**——探针链路自己坏掉时它恰恰说一切正常（2026-12-04 真机复现）。
#
# 现在的口径（本脚本 = 那个 job 的薄壳正文）：
#   1. 解析 main 的**完整 SHA**（`git ls-remote`；失败回落 GitHub API）——不用分支名取文件；
#   2. `--check`：无漂移 ⇒ `plane_sync OK`（当心跳）；
#   3. 有漂移 ⇒ **先修**（`lemeng-sync.sh <SHA>`，不带 `--prune`），修完**必须复核**；
#      复核通过 ⇒ `plane_sync OK … healed=N: <文件>`（自愈可见，不静默改机器）；
#   4. `--check` 自己失败 / 同步失败 / 复核仍漂移 ⇒ `plane_sync ERR <原因>`（原因排在最前：
#      探针 detail 只留 200 字，文件清单在后）。
#
# 退出码（分层告警的落点）：0 = 绿，或红但探针已投出（数据面告警单出口是 OO ⇒ 桥 ⇒ 企微，
#   不拿 job 失败再喊一遍）；1 = **探针没投出去**（OO 出口断了，这时才轮到 job 失败兜底）；
#   2 = 用法错。
#
# 用法：sh /opt/lemeng-sync-or-heal.sh        （openship job command；cron 每小时）
# 可选 env：SYNC_PROXY（默认公网 EIP，同 lemeng-sync.sh）、SYNC_TOOL、EMIT_CMD、SHA_CMD（测试注入）。
#
# ⚠️ 「发现即修」会直接改 `/opt`：那是**投递物**，不是可编辑的工作区（在服务器上手改文件本身
#    就违反唯一通道）；本脚本每次都把它对齐回 main 的 lock。孤儿文件只报告不删（删要 `--prune`，
#    仍由人显式决定）。
set -u

SYNC_TOOL=${SYNC_TOOL:-/opt/lemeng-sync.sh}
EMIT_CMD=${EMIT_CMD:-python3 /opt/lemeng-emit-probe.py}
# 智能代理缺省值与 lemeng-sync.sh 同源（公网 EIP；内网 10.0.0.8:4878 被云安全组拦）
SYNC_PROXY=${SYNC_PROXY:-http://113.250.177.229:4878}
REPO_URL=${REPO_URL:-https://github.com/MYTech-Co-LTD/platform-core.git}
API_URL=${API_URL:-https://api.github.com/repos/MYTech-Co-LTD/platform-core/commits/main}
CHECK=plane_sync

# ⚠️ 双引号里变量名后面紧跟中文/全角标点的，一律写 `${VAR}`：macOS 的 /bin/sh 是 bash 3.2，
#    它会把多字节字符吃进变量名（`$_src（` ⇒ `Unbound variable`）；dash 上不报 ⇒ 只在本地测试炸。
# ── 纯函数（单测从这里抽）──────────────────────────────────────────────────────────

# 把 lemeng-sync 的输出（stdin）提炼成一行结论：`<ok|drift|failed> <漂移数> <文件名…>`。
# ⚠️ 只有 `SYNC_OK` / `SYNC_DRIFT` 才算给出了结论；其余（LOCK_FETCH_FAILED 等）一律 `failed`
#    ——旧判据「数 DRIFT 行」会把「没结论」当成「零漂移」。
verdict_of() {
  awk '
    /^SYNC_OK/    { v = "ok" }
    /^SYNC_DRIFT/ { v = "drift"; n = $2 }
    /^DRIFT /     { f = $2; m = split(f, a, "/"); files = files (files == "" ? "" : " ") a[m] }
    END { printf "%s %s %s\n", (v == "" ? "failed" : v), (n == "" ? 0 : n), files }
  '
}

# 从输出里挑**失败原因**一行（stdin）：
#   ① 优先 `失败字面量`（`LOCK_FETCH_FAILED:` / `FETCH_FAILED:` …——大写标识符 + 冒号）；
#   ② 都没有就取最后一条非空行（不认识的新失败形态也不许报空原因）。
# ⚠️ 别图省事取 `tail -1`：真工具的末行常是 `  ⇒ 不要跳过这一步…` 这类**提示**，原因在它上一行，
#    而探针 detail 只留 200 字 ⇒ 选错行等于把原因丢了。
reason_of() {
  awk 'NF && /^[A-Z][A-Z0-9_]*: / { print; found = 1; exit }
       NF { last = $0 }
       END { if (!found && last != "") print last }'
}

# 把 verdict_of 的一行拆进 `_verdict` / `_n` / `_files`（在当前 shell 生效，不是子 shell）。
# ⚠️ 刻意不用 `set -- $(…)`：那会按空格分词并**做 glob 展开**（文件名含 `*` 就会炸成别的词）。
split_verdict() { # $1="<ok|drift|failed> <n> <文件名…>"
  _verdict=${1%% *}
  _rest=${1#* }
  _n=${_rest%% *}
  _files=${_rest#* }
}

# 从 `git ls-remote <repo> refs/heads/main` 的输出（stdin）取 main 的完整 40 位 SHA。
main_sha_from_ls_remote() {
  awk '$2 == "refs/heads/main" && length($1) == 40 && $1 ~ /^[0-9a-f]+$/ { print $1; exit }'
}

# 投一行探针；返回投递状态（0 = 已投）。真探针是 /opt/lemeng-emit-probe.py → OO data_plane_probes。
emit() { # $1=verdict $2=detail
  # shellcheck disable=SC2086  # EMIT_CMD 是「命令 + 固定参数」形态，刻意按词拆开
  $EMIT_CMD "$CHECK" "$1" "$2"
}

# ── 编排 ───────────────────────────────────────────────────────────────────────────

main_sha() {
  # low-speed 两个 env 是「别无限挂住」的保险：代理黑洞时没字节流动即超时退出，转走 API 回落。
  _s=$(GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=30 \
       git -c http.proxy="$SYNC_PROXY" ls-remote "$REPO_URL" refs/heads/main 2>/dev/null \
       | main_sha_from_ls_remote)
  if [ -n "$_s" ]; then printf '%s\n' "$_s"; return 0; fi
  # git 不可用 / 失败 ⇒ 回落 GitHub API（与旧 job 同一来源；匿名限额 60 次/小时，本 job 每小时 1 次）
  curl -sS --max-time 30 "$API_URL" 2>/dev/null \
    | sed -n 's/.*"sha"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' | head -1
}

# 对齐到 $1（main 全 SHA）。返回 0 绿 / 1 红（探针已投）/ 2 探针没投出去。
heal() { # $1=main 全 SHA
  _sha=$1
  _short=$(printf %.8s "$_sha")
  _out=$("$SYNC_TOOL" "$_sha" --check 2>&1); _rc=$?
  split_verdict "$(printf '%s\n' "$_out" | verdict_of)"
  # 漂移清单只在 check 这一轮有效：后面两次 split_verdict 会覆盖 _n/_files
  # （复核通过时 _n=0）⇒ 先落独立变量，后面的 detail 一律引用 _dn/_dfiles。
  _dn=${_n}; _dfiles=${_files}
  case "$_verdict" in
    ok)    emit OK "rev=${_short} drift=0" || return 2; return 0 ;;
    drift) ;;
    *)     emit ERR "check 没给出结论 rc=${_rc}: $(printf '%s\n' "${_out}" | reason_of)" || return 2
           return 1 ;;
  esac

  # 有漂移 ⇒ 先修。自动同步 = 把「合并后人工跑一次 lemeng-sync」做成默认动作。
  _sync=$("$SYNC_TOOL" "$_sha" 2>&1); _src=$?
  split_verdict "$(printf '%s\n' "$_sync" | verdict_of)"
  if [ "${_verdict}" != "ok" ]; then
    _detail="同步失败 rc=${_src} drift=${_dn}: $(printf '%s\n' "${_sync}" | reason_of)"
    [ -n "${_dfiles}" ] && _detail="${_detail} 文件: ${_dfiles}"
    emit ERR "${_detail}" || return 2
    return 1
  fi

  # 修完必须复核：同步「成功」不等于 /opt 真的对齐了（半截写、被别的东西覆盖…）。
  _re=$("$SYNC_TOOL" "$_sha" --check 2>&1); _rerc=$?
  split_verdict "$(printf '%s\n' "$_re" | verdict_of)"
  if [ "${_verdict}" = "ok" ]; then
    emit OK "rev=${_short} drift=0 healed=${_dn}: ${_dfiles}" || return 2
    return 0
  fi
  _detail="复核后仍漂移 rc=${_rerc}: $(printf '%s\n' "${_re}" | reason_of)"
  [ -n "${_dfiles}" ] && _detail="${_detail} 文件: ${_dfiles}"
  emit ERR "${_detail}" || return 2
  return 1
}

run_main() {
  _sha=$(${SHA_CMD:-main_sha})
  if [ -z "$_sha" ]; then
    emit ERR "取不到 main SHA（git ls-remote 与 GitHub API 都失败）" || return 1
    return 0
  fi
  heal "$_sha"; _rc=$?
  [ "$_rc" = 2 ] && return 1     # 探针没投出去 ⇒ job 失败兜底
  return 0                        # 绿 / 红都由探针承载，不拿 job 失败再喊一遍
}

case "${1:-}" in
  '') run_main ;;
  -h|--help) sed -n '2,/^set -u$/p' "$0"; exit 0 ;;
  *) echo "用法：sh $0（无参数；由 openship job data-plane-sync-check 每小时调用）" >&2; exit 2 ;;
esac
