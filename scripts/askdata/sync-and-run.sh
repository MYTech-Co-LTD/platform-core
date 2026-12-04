#!/bin/sh
# askdata 演进回路 P1 宿主侧入口（openship job 的 command）。
#
# 前置：`self-update.py` 须已在 /var/lib/askdata/（首次安装人工投递一次）；其余脚本
#   （export/attribute/verify + /opt/lemeng-emit-probe.py）由它按 main 当前提交的 lock 自动对齐
#   （#3118：宿主脚本不随应用镜像走，以前靠人工 curl——仓里改了、机器上还是旧版，且无人发现）。
#   **缺文件就响亮失败**（set -eu + 显式校验），不静默空转。
# 凭据：只在**本 shell 内** source /etc/openobserve-ingest.env，不回显、不进任何输出。
# 失败语义：任一步非 0 即整体退出 1（fail-fast，不用 || true 吞）。
#
# 【源定位与产出新鲜度】（2026-12-04，#3102）：
#   旧实现把源卷路径写死成 /var/lib/docker/volumes/openship-platform-core-shanhai-openclaw_state/_data。
#   openclaw 从数据机 8281d598 迁到应用机 f225d818 后，job 仍钉在旧机读**冻结卷**——每小时
#   「成功」、水位不前进，askdata_trace 静默停摆 15 天（job_liveness 只判跑没跑，全程绿灯）。
#   ⇒ 两条判据：
#     ① 源必须是**本机正在运行的那个 openclaw 容器**的挂载（没有容器 = 钉错机器）；
#     ② 导出后用「源库 max(created_at) − 水位 ts」算落后，超阈值投 ERR 探针（源在动、流不前进）。
set -eu

D=/var/lib/askdata

# ── ⓪ 自更新（#3118）：按 main 当前提交的 data-plane.lock 对齐本目录脚本 ─────────────
# 自更新器必须先在（它自己也在锁里，之后随每轮自更新）。失败**不阻断导出**（数据流不断），
# 但会投 askdata_scripts_stale ERR 探针——「脚本落后」必须可见，不再静默。
# 覆盖走「同目录临时文件 + rename」：不撕裂正在执行的本脚本（sh 边读边执行）。
[ -r "$D/self-update.py" ] || { echo "SYNC_FAIL missing $D/self-update.py（首次安装需人工投递一次）"; exit 1; }
if [ "${ASK_SELF_UPDATE:-1}" = 1 ]; then
  python3 "$D/self-update.py" --dir "$D" --proxy "${SYNC_PROXY:-http://113.250.177.229:4878}" \
    || echo "SELF_UPDATE_FAILED：继续用现有脚本导出（已投 askdata_scripts_stale 探针）" >&2
fi

# ── ① 源定位：从运行中的容器反推状态卷（卷名随部署，不写死）───────────────────────
OC=$(docker ps --format '{{.Names}}' 2>/dev/null | grep -i openclaw | head -1 || true)
if [ -z "${OC:-}" ]; then
  if [ -r /opt/lemeng-emit-probe.py ]; then
    python3 /opt/lemeng-emit-probe.py "askdata_trace_lag" ERR \
      "本机没有运行中的 openclaw 容器——导出 job 可能钉错机器（源卷不可达）" || true
  fi
  echo "SYNC_FAIL 本机没有运行中的 openclaw 容器（job 钉错机器？）" >&2
  exit 1
fi
V=$(docker inspect "$OC" --format '{{range .Mounts}}{{if eq .Destination "/home/node/.openclaw"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
[ -n "${V:-}" ] || { echo "SYNC_FAIL openclaw 容器缺 /home/node/.openclaw 挂载（${OC}）" >&2; exit 1; }

# 2026-10-21：不再写死 main。**每个 agent 一份水位**——否则新 agent 的 seq 从 1 开始、
# 全都小于全局水位 ⇒ 永久静默跳过（不报错、不告警、trace 里就是没有）。
# export-transcript.py 已支持 ASK_TRACE_WM 覆盖，故只改本文件。
AGENTS_GLOB="$V"/agents/*/agent/openclaw-agent.sqlite

for f in "$D/export-transcript.py" "$D/attribute.py" "$D/verify.py" /opt/lemeng-emit-probe.py; do
  [ -r "$f" ] || { echo "SYNC_FAIL missing $f"; exit 1; }
done
set -- $AGENTS_GLOB
[ -r "$1" ] || { echo "SYNC_FAIL 找不到任何 agent 的 session db（${AGENTS_GLOB}）"; exit 1; }
[ -r /etc/openobserve-ingest.env ] || { echo "SYNC_FAIL missing /etc/openobserve-ingest.env"; exit 1; }

set -a; . /etc/openobserve-ingest.env; set +a

for db in $AGENTS_GLOB; do
  [ -r "$db" ] || continue
  a=$(basename "$(dirname "$(dirname "$db")")")
  echo "AGENT $a"
  ASK_TRACE_WM="$D/export.watermark.$a" python3 "$D/export-transcript.py" "$db"
  # ── ② 产出新鲜度：源库比水位新超阈值 ⇒ ERR 探针（#3102）────────────────────────
  # 为什么在导出后立刻算：源与水位都由本脚本持有；源在动、水位不动 = 导出落后。
  # 阈值默认 360 分钟：正常追赶（每轮 2000 条）不会误报；真实停摆（15 天那次）必报。
  # 读不到任一侧 ⇒ 不投（不编）；`idle`（源库无事件）= 正常，不投。
  _lag=$(python3 - "$db" "$D/export.watermark.$a" <<'PY'
import json, sqlite3, sys
db, wm = sys.argv[1], sys.argv[2]
try:
    ts = int(json.load(open(wm, encoding='utf-8')).get('ts', 0))
except Exception:
    ts = 0
try:
    con = sqlite3.connect('file:%s?mode=ro' % db, uri=True)
    row = con.execute('select max(created_at) from transcript_events').fetchone()
    src = int(row[0] or 0)
except Exception:
    print('unknown'); raise SystemExit
if src <= 0:
    print('idle'); raise SystemExit
print(src - ts)
PY
)
  case "${_lag}" in
    ''|*[!0-9]*) : ;;
    *)
      if [ "${_lag}" -gt $(( ${ASK_TRACE_LAG_ALERT_MINUTES:-360} * 60000 )) ]; then
        python3 /opt/lemeng-emit-probe.py "askdata_trace_lag:${a}" ERR \
          "源库比导出水位新 $(( _lag / 60000 )) 分钟（agent=${a}；源在动、流不前进）" || true
      fi
      ;;
  esac
  # #963：判据侧也按 agent 一份水位（旧版每轮重扫末 5000 行 ⇒ 重复上报 + rule_ver 混版）
  ASK_ATTR_WM="$D/attribute.watermark.$a" python3 "$D/attribute.py" "$db"
  # W1：强/弱/负信号（同样按 agent 一份水位；未尘埃落定的轮会压住水位，下一轮重读）
  # 租户隔离键**必填**：缺失就响亮失败，绝不用猜的 org 写 OO（fail-closed）。
  # 校验只挡 verify 这一步（export/attribute 不依赖它）；job 会在此非零退出，不静默跳过信号。
  [ -n "${ASK_VERIFY_ORG:-}" ] || { echo "SYNC_FAIL missing ASK_VERIFY_ORG"; exit 1; }
  ASK_VERIFY_WM="$D/verify.watermark.$a" python3 "$D/verify.py" "$db"
done
