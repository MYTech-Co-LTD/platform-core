#!/bin/sh
# materialize.sh — 乐檬数据面 dbt 物化的命令真身（openship job `lemeng-dbt-materialize` 只调 `sh /opt/lemeng-materialize.sh`，#679）
#
# ① 为什么进仓：此前命令只活在 openship job 里（无版本、无 diff 可评审），SOP 手抄名单已经
#    漂移过（2026-10-15 停在 26 节点），且 #677 假绿（新模型漏加名单 ⇒ 解析数涨、执行集不变、
#    run 照绿）正是这套「手抄 + 无守卫」的结构性产物。
#
# ② 为什么全量 build、当初没有 --select（#679 用户裁决 + 26/26 实证）：仓内 23 模型（stg×14 + fct×9）
#    + 3 种子 = 26 节点，与去名单前的白名单**逐一对上**——全量执行与今日行为逐节点等价，
#    但新模型从此**自动纳入**，#677 假绿在结构上不可能再发生。副产收益：孤儿 singular 测试
#    `audit_lemeng__retail__hour_row_count`（无 ref()，白名单态被解析但从未执行）从今天起每天真跑——
#    它红是**真断崖信号**（同小时行数低于 14 天中位数的 0.5 倍），不是 job 故障。
#    将来若真出现「不该日物化」的模型，用该模型的 config 或 `--exclude` 表达，**不要恢复 job 级名单**。
#    ⚠️ 2026-10-17 起「全量」的含义收窄为**本数据面拥有的域内全量**（`DATA_PLANE_DOMAINS`）：
#    多个数据面共用一棵 dbt/ 树，不裁剪时**两侧互 build 对方模型**（本方侧反向泄漏／对方侧 dbt 红）。
#    裁剪落在 `dbt_project.yml` 的**按路径 `+enabled`**（即 ② 说的「用模型 config 表达」），
#    不是本脚本里的名单 —— 本脚本只负责把**域身份**（一个部署属性）透传进去。
#    ⚠️ **2026-10-18 补漏：`+enabled` 管不到 `dbt/tests/`。** `+enabled` 是按 `models:` 路径配的，
#    而 singular test 住在 `dbt/tests/` ⇒ 真机实测：forms 面上**乐檬的 singular test 照跑**，
#    去读本面并不存在的 `lemeng/` 前缀 ⇒ 该域 dbt 红 ⇒ 本域水位写不进去。故逐域 build 现在
#    带一个**派生**选择器（见 `mat_dbt_args`）：`path:models/<域>` + `config.materialized:seed`
#    + `path:tests/<域>`。**它仍不是 ② 反对的那种手抄名单** —— 三个片段全部从域身份 + 目录树
#    派生，#677/#679 的「新模型自动纳入」性质不变（新模型落在本域目录下就自动进选择集）；
#    同时**保住了孤儿哨兵** `audit_lemeng__retail__hour_row_count`（它在 `tests/lemeng/` 下，
#    被 `path:tests/lemeng` 选中；若只用 `path:models/<域>` 会把它漏掉）。
#
# ⑤ 为什么**逐域**跑（2026-10-17，爆炸半径）：`data.load_log` 是全部 relation 新鲜度的单一水位
#    来源，而 dbt 一红就整体 exit 1 ⇒ 一个模型红 = **所有** relation 的 data_as_of 一起停
#    （同日实测两次：#833、#834 各自新增的 audit 各红一次，两次都冻结全量）。逐域跑后，红的域
#    不落账、其余域照常落账 ⇒ 故障面收窄到该域。**仍不是按需名单**（#679）：命令还是 `build`、
#    无 `--select`，域裁剪仍由 `+enabled` 表达，本脚本不持模型名单 —— 只是把域身份逐次收成单个值。
#    （2026-10-18 起本脚本**确实**加了一个 `--select`，但它是**从域身份派生**的三段式，不是手抄
#     名单；理由见上一段的「补漏」与 `mat_dbt_select`。头注 ② 的「26/26 全量」性质与之不冲突：
#     选择集仍随目录树自动增长。）
#
# ③ env 舞步：值一律运行时从运行中的容器 `docker inspect` 取（不落盘、不落 job 配置），
#    再以 `docker run -e VAR`（**透传形态**，只带键名）传给 dbt 容器 ⇒ 值不进 ps。
#    AK/SK **不注入**：模型不建 S3 secret，pg_duckdb 的持久 secret 直读湖——
#    多注入反而可能覆盖持久 secret（别「修」这个）。
#
# ④ 退出码契约：0 ⇒ 末行 `MATERIALIZE_OK`；1 ⇒ `MATERIALIZE_FAILED:<missing_env|dbt_build|noop>`。
#    `noop`（2026-11-07，#1537）：dbt 退出 0 **不等于**建了东西——选择器空匹配时 dbt 只打印
#    `Nothing to do.` 就退出 0。判据落 `mat_log_has_build`：日志须含 `PASS=<n>` 汇总行且不含
#    `Nothing to do`；否则本档/本域不落账并判失败（宁可红，也不报一个没物的 MATERIALIZE_OK）。
#    retry 由 openship job 配置承担（现状 retry 2×/300s）。
#    ⚠️ 2026-10-17 起 `dbt_build` 是**逐域**判的：域是**串行跑、跑完一个域就落一次账**，
#    红的域不落账、其余域照常落账，最后统一 exit 1（见 ⑤）。⇒ 一次红不再冻结**全部**新鲜度。
#    ⚠️ 本文件里 `$VAR` 相邻中文一律写 `${VAR}`（issue #212，bash 3.2 会把多字节首字节吃进变量名）。
set -eu

# 档位白名单（2026-11-12 卫生项）：**拼错的档位必须响亮失败**，不能落进全量档。
# 为什么：下面的分支只认 tables/tick/audit/hourly，其余一律走文件末尾的「全量构建」——
# 把 `hourly` 写成 `hourl` 的代价是**一次全史物化**（小时级、与 tick 抢锁），而日志里
# 只有一行 `scope=hourl mode=full_build`，没人会注意到。放在**任何 env 探查之前**判，
# 这样连容器不在的机器上也能立刻得到「档位拼错了」而不是 missing_env。
SCOPE=${MATERIALIZE_SCOPE:-full}
case "$SCOPE" in
  full|tables|tick|audit|hourly|backfill) ;;
  *)
    echo "materialize: 未知档位 MATERIALIZE_SCOPE='${SCOPE}'（允许：full / tables / tick / audit / hourly / backfill）" >&2
    exit 2
    ;;
esac

# 模式必须先于仓根推导定义（R 在文件前段就要用）。
MATERIALIZE_MODE=${MATERIALIZE_MODE:-host}
if [ "$MATERIALIZE_MODE" = container ]; then
  # 容器模式：仓根由脚本自身位置推导（scripts/lemeng → ../..），镜像内即 /app。
  _SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  R=${MATERIALIZE_REPO_DIR:-$(CDPATH= cd -- "$_SELF_DIR/../.." && pwd)}
else
  R=${MATERIALIZE_REPO_DIR:-/opt/platform-core-data/platform-core}
fi
# dbt 的工作目录：镜像内 /app 由 root 拥有、以 node 运行⇒不可写。容器模式把 profiles/target
# 放可写目录；宿主模式沿用原路径（$R/dbt 与 $R/dbt/target），行为不变。
if [ "$MATERIALIZE_MODE" = container ]; then
  PROFILES_DIR=${MATERIALIZE_PROFILES_DIR:-/tmp/dbt-profiles}
  TARGET_DIR=${MATERIALIZE_TARGET_DIR:-/tmp/dbt-target}
  LOG_DIR=${MATERIALIZE_LOG_DIR:-/tmp/dbt-logs}
else
  PROFILES_DIR=$R/dbt
  TARGET_DIR=$R/dbt/target
fi
mkdir -p "$PROFILES_DIR" "$TARGET_DIR" 2>/dev/null || true
PG_CT=${MATERIALIZE_PG_CT:-openship-platform-core-shanhai-data-pg_duckdb}
CONSOLE_CT=${MATERIALIZE_CONSOLE_CT:-openship-platform-core-shanhai-data-lemeng-console-3120}
PLAT_CT=${MATERIALIZE_PLAT_CT:-openship-platform-core-shanhai-postgres}
NETWORK=${MATERIALIZE_NETWORK:-openship-platform-core-shanhai-data}
IMAGE=${MATERIALIZE_DBT_IMAGE:-platform-core-dbt:local}

# ── 判别面（materialize.test.sh 从这里抽函数测；这些函数不许碰 docker）──────────
# 透传键清单：只透传**键名**（`-e VAR` 形态）——值写进 argv 就进 ps。
# 键集 12 个：DBT_HOST 是字面量（服务名，非敏感）；AUDIT_WINDOW_START/PATTERNS 由
# hourly 档在主流程里 export（#1614 窗口对账）；MAT_CLOSED_BEFORE 由主流程 export（闭窗读，
# 2026-11-08 P0）；其余 8 个由下方 export 供值。
mat_env_args() {
  printf '%s ' \
    -e DBT_HOST=pg_duckdb \
    -e DBT_USER -e DBT_PASSWORD -e DBT_DBNAME \
    -e LEMENG_ZOS_BUCKET -e LEMENG_ZOS_REGION -e LEMENG_ZOS_ENDPOINT \
    -e LEMENG_SUBJECT_ORG \
    -e DATA_PLANE_DOMAINS \
    -e AUDIT_WINDOW_START -e AUDIT_WINDOW_PATTERNS \
    -e MAT_CLOSED_BEFORE
}
# dbt 命令：`build`（seed+model+test 一把跑，按 DAG 依赖序）。**选择器由调用方按域追加**
# （`--select "$(mat_dbt_select <域>)"`），所以本函数只给固定前缀。
# ⚠️ `--threads 1`（2026-10-28，issue #1157）：**并发连接数直接决定 pg_duckdb 的内存峰值**
#   （每连接一个 DuckDB 实例，`duckdb.memory_limit=1536MB`/连接）。实测：默认 2 线程物化期间
#   postmaster 反复 `terminating any other active server processes; reinitializing`，该轮测试大面积
#   `Database Error`（07:27 那轮 PASS=12 ERROR=41），而空闲期零重启 ⇒ 与 dbt test 阶段严格同步。
#   串行化把峰值压到单连接；代价是物化时长约 ×1.5~2。**本函数体保持单行 printf**：
#   `materialize.test.sh` 用「剥首行与闭括号行、取载荷首词」的方式抽取命令，插注释会打挂该断言。
mat_profiles_dir() {
  printf '%s' "${PROFILES_DIR:-/usr/app}"
}
mat_target_dir() {
  printf '%s' "${TARGET_DIR:-$R/dbt/target}"
}
# 节点级重试的失败名单（hourly / tables 两档共用；#3229）。
# 输出 = 空格分隔的失败节点名；空 = 不用重试。用法：mat_retry_nodes <rc 文件> "<本轮传给 dbt 的 --select 原样>"
# ⚠️ 退出码 = 0 ⇒ **恒空，且根本不读 run_results.json**。dbt-target 是 executor 的**共享卷**
#   （deploy/data-compose.yml：`dbt-artifacts:/app/dbt-target`，应用单元的 server 只读挂同一目录取
#   manifest）⇒ 并发 job 共用同一份 run_results.json，谁后收尾谁覆盖。旧逻辑「先读名单、后看退出码」
#   在两个 job 同一秒收尾时会读到**别人的**失败清单 ⇒ 全绿的 job 去重试别人的节点、把自己判红
#   （2026-12-14 真机：dbt_hourly_inventory 09:13 / 13:13 两次，自身 Done. PASS=2 ERROR=0）。
# 退出码 ≠ 0 ⇒ 只认 `args.select` 与本轮一致的 run_results（判归属在 dbt-failed-nodes.py 里，按词比——
#   dbt 把 `--select "a b"` 记成 ["a","b"]；形状判不了时保持旧行为，别把节点级重试静默关掉）。
# 调用方判据：输出空 ∧ rc=0 ⇒ 收工；输出空 ∧ rc≠0 ⇒ 不猜、直接判失败；非空 ⇒ 只重试这些节点。
# 同类先例：recon-ledger-guard.mjs 用独立 target 目录躲的是同一件事（见其脚本头注）。
mat_retry_nodes() {
  [ "$(cat "$1" 2>/dev/null)" = 0 ] && return 0
  python3 "$R/scripts/lemeng/dbt-failed-nodes.py" "$(mat_target_dir)/run_results.json" "$2" 2>/dev/null || true
}
mat_dbt_args() {
  printf '%s ' build --profiles-dir "$(mat_profiles_dir)" --threads 1
}
# dbt 执行适配：宿主模式 = 一次性 dbt 镜像（原行为）；容器模式 = 镜像内 dbt CLI（cwd=dbt 工程）。
mat_dbt() {
  if [ "$MATERIALIZE_MODE" = container ]; then
    ( cd "$R/dbt" && dbt "$@" )
  else
    docker run --rm --network "$NETWORK" -v "$R/dbt:/usr/app" $(mat_env_args) "$IMAGE" "$@"
  fi
}
# **按域派生**的选择器（不是手抄名单）：三段都由「域身份 + 目录树」得出 ——
#   `path:models/<域>`           本域的模型（其 schema tests 随之间接选中）
#   `config.materialized:seed`   seed 全域共享（不按域分），照旧加载
#   `path:tests/<域>`            本域的 singular test（含无 ref() 的孤儿哨兵）
# 为什么不用 `+enabled` 一把梭：它只作用于 `models:` 路径，管不到 `dbt/tests/`（见头注 ②）。
# ⚠️ 它**必须**作为 docker run 行里的**一个带引号的实参**传下去：塞进 `$(mat_dbt_args)`
#    这种命令替换里会被词分割切成三段，dbt 只会收到 `--select path:models/<域>` 一小截。
mat_dbt_select() { # $1=域 → 打印给 --select 的**单个**值（调用方自己加引号）
  printf '%s' "path:models/$1 config.materialized:seed path:tests/$1"
}
# 车道事实源解析（路线图 A1/A2/A3）：`scripts/lemeng/data-lanes.json` 是车道归属的唯一事实源，
# registry job 只传车道名（`retail_10m` / `nonretail_1h.<domain>` / `daily_report`），
# 模型清单由本函数解析，避免在 registry 里手抄第二份名单。
# 输出：空格分隔的模型名（dbt `--select` 的并集语法）；未知车道/空清单 ⇒ 非零 + 点名（fail loud）。
mat_lane_select() { # $1=车道名
  _lane_cfg="${R}/scripts/lemeng/data-lanes.json"
  [ -f "$_lane_cfg" ] || {
    echo "materialize: 车道事实源缺失：${_lane_cfg}" >&2
    return 1
  }
  python3 - "$_lane_cfg" "$1" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
lane = sys.argv[2]
lanes = cfg.get('lanes', {})
if lane == 'retail_10m':
    models = lanes.get('retail_10m', {}).get('models', [])
elif lane == 'daily_report':
    models = lanes.get('daily_report', {}).get('models', [])
elif lane.startswith('nonretail_1h.'):
    domain = lane.split('.', 1)[1]
    models = lanes.get('nonretail_1h', {}).get('domains', {}).get(domain, [])
else:
    sys.stderr.write(f'materialize: 未知车道 {lane}\n')
    sys.exit(1)
if not models:
    sys.stderr.write(f'materialize: 车道 {lane} 没有模型\n')
    sys.exit(1)
print(' '.join(models))
PY
}
# 窗口对账的窗口参数（today−10 .. 昨天）：打印 `"<start> <月段字符类>"`，供 hourly 档与
# 每日窗口对账（MATERIALIZE_AUDIT_WINDOW=1）共用。为什么是 10 天：① 不能宽于增量 mart 的
# lookback（`max(bizday)−10`，更老的分区是建表快照 ⇒ 放宽必假红，2026-11-07 实测 transfer
# 2260 条差异全落在 10-01..10-27）；② 又不能窄于 recon-restate 的窗口（T-3..T-9）——
# 7 天窗恰好把重述最深的 T-8/T-9 漏掉（2026-11-17 发现）。10 = 重述深度 9 + 1 天余量。
# 三个数字（模型 cutoff / 本函数 / restate 窗口）由 `scripts/check-lookback-consistency.mjs` 钉住。
audit_window_pair() {
  python3 - <<'PY'
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
today = datetime.now(ZoneInfo('Asia/Shanghai')).date()
first_this = today.replace(day=1)
first_prev = (first_this - timedelta(days=1)).replace(day=1)
def fuse(a, b):
    out = ''
    for ca, cb in zip(a, b):
        out += ca if ca == cb else f'[{ca}{cb}]'
    return out
ym1, ym2 = first_prev.strftime('%Y-%m'), first_this.strftime('%Y-%m')
print((today - timedelta(days=10)).isoformat(), fuse(ym1, ym2) + '-*')
PY
}
# 月度对账的窗口参数（**最后一个已封版月**）：打印 `"<start> <YYYY-MM-*>"`，供
# `MATERIALIZE_AUDIT_MONTH=1` 的月度族使用。为什么不是 today−10：被审 mart 的 grain 是月
# （`fct_purchase_concentration.bizday` = 月初），日窗口与整月桶结构性不可比（#3038）。
# 封版规则与 dbt 宏 `audit_month_start/end` **同源**：month(today−2) 的上一月——
# 该月最后一天 < today−2 才封版；12-01/02 仍审上月（月末两天还在 T-1/T-2 重采窗）。
# ⚠️ 不要写成 `today - timedelta(days=N)` 的 print 形态：`check-lookback-consistency.mjs`
# 用该正则抓「审计窗口天数」，月度窗不是天数窗，混进去会让门禁读错数。
audit_month_pair() {
  python3 - <<'PY'
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
today = datetime.now(ZoneInfo('Asia/Shanghai')).date()
cut = (today - timedelta(days=2)).replace(day=1)
start = (cut - timedelta(days=1)).replace(day=1)
print(start.isoformat(), start.strftime('%Y-%m') + '-*')
PY
}
# 判「dbt 真的建了东西」（#1537）：日志必须既有 `PASS=<n>` 汇总行、又不含 `Nothing to do`。
# 只有退出码不够——选择器匹配不到任何节点时 dbt 打印 `Nothing to do.` 并退出 0，照着打
# MATERIALIZE_OK 就是假绿（模型根本没建，水位还会假前进）。$1=日志文件；0=真跑过。
mat_log_has_build() {
  [ -f "$1" ] || return 1
  if grep -q 'Nothing to do' "$1"; then return 1; fi
  grep -Eq 'PASS=[0-9]+' "$1"
}
# 守卫：关键值缺失即响亮失败（fail-fast）。$1=名字（报错定位用） $2=值
mat_require() {
  [ -n "$2" ] && return 0
  echo "MATERIALIZE_FAILED:missing_env 取不到 ${1}（容器不在，或该容器没注入这个 env？）" >&2
  return 1
}
# 物化落账 DDL（spec §10.1 + §10.7.2）：幂等建表 + 幂等补逐关系水位两列（relation/max_bizday，
# 可空、兼容旧行）。抽成纯函数是判别面——materialize.test.sh 从本脚本抽真函数断言形状，不复制实现。
# （PASS/ERROR 的落位归水位语句 mat_watermark_sql 管，这里只管 schema。）
mat_load_log_sql() {
  printf '%s\n' \
    'CREATE SCHEMA IF NOT EXISTS data;' \
    'CREATE TABLE IF NOT EXISTS data.load_log(materialized_at timestamptz default now(), tests_pass int, tests_error int, status text);' \
    'ALTER TABLE data.load_log ADD COLUMN IF NOT EXISTS relation text;' \
    'ALTER TABLE data.load_log ADD COLUMN IF NOT EXISTS max_bizday date;'
}
# 逐表水位 INSERT（spec §10.7.2）：$1=tests_pass $2=tests_error，$3..=`表名=max_bizday` 成对。
# 全部语句包在一个 BEGIN..COMMIT 里：now() 取**事务起点** ⇒ 同一次物化的全部行共享同一
# materialized_at（data_as_of = max(materialized_at) 与逐行语义都靠这个一致）。
# 旧「仓级」行（relation NULL）自本版起不再新写——历史行保留，水位查询只认 relation 非空。
#
# ⚠️ **为什么水位值由调用方算好、以字面量塞进来**（2026-11-07 真机实证，issue #1624）：
#   原形态是 `INSERT … SELECT max(bizday) … FROM staging.<视图>`，现真机报
#   **`ERROR: DuckDB does not support modififying Postgres tables`** ——
#   staging 模型自 2026-11-02（#1275 明细 staging 翻直读湖视图）起是**湖视图**，
#   pg_duckdb 把 `read_parquet` 扫描交给 DuckDB 引擎执行，而 DuckDB 引擎写不了 PG 堆表。
#   实测三分对照（2026-11-07）：
#     · `select max(bizday) from staging.stg_lemeng_branch_expense` ⇒ 2026-11-06 ✅
#     · `insert … select max(bizday) … from 同一视图` ⇒ 上述 ERROR ❌
#     · `insert … values ('x', date '2026-11-07', …)` ⇒ INSERT 0 1 ✅
#   ⇒ 取最大值用**纯 SELECT**（DuckDB 执行没问题），再以**字面量** INSERT（纯 PG 路径）。
#   历史 `stg_lemeng_*` 水位停在 2026-10-29 —— 正好是这次失败的起点，别再以为它一直在写。
mat_watermark_sql() {
  _wp=$1; _we=$2; shift 2
  case "$_wp" in ''|*[!0-9]*) _wp=NULL ;; esac
  case "$_we" in ''|*[!0-9]*) _we=NULL ;; esac
  printf 'BEGIN;\n'
  for _pair in "$@"; do
    _wt=${_pair%%=*}
    _mb=${_pair#*=}
    [ "$_pair" = "$_wt" ] && _mb=''
    # 表名拼进 SQL 前按标识符安全形状收口：异常名 fail-soft 跳过 + 告警点名（缺一张表的水位
    # 可由下次物化补上，不该让一个异常名炸掉整批，更不能把垃圾拼进 SQL）。
    # ⚠️ 形状判定**必须钉死 locale**（CI fix round 1）：`case "$_wt" in *[!a-z0-9_]*)` 的
    # 括号区间按**运行时 collation** 解释——glibc 的 UTF-8 locale 里 a-z 的排序跨度罩住
    # 大写字母（A 排在 a 与 b 之间），与 macOS 的 ASCII 语义相反 ⇒ 同一个名字两平台判定
    # 相反（实测：stg_OK1 本地判「安全」、CI 判「异常跳过」⇒ INSERT 缺失、门禁红）。
    # 故改用 `LC_ALL=C grep` 逐字节判「含 a-z0-9_ 之外的字符」——C locale 无 collation
    # 概念，跨平台确定。大写名判异常也是**正确语义**：PG 未加引号的标识符折叠成小写，
    # `staging.stg_OK1` 本来就指不到那张表。
    if [ -z "$_wt" ] || printf '%s' "$_wt" | LC_ALL=C grep -q '[^a-z0-9_]'; then
      echo "materialize warn: 水位跳过异常表名 ${_wt}" >&2
      continue
    fi
    # max_bizday 只接受 `YYYY-MM-DD` 字面量形状；其余（空/异常）落 NULL，绝不拼进 SQL。
    case "$_mb" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) _mbsql="date '${_mb}'" ;;
      *) _mbsql='NULL' ;;
    esac
    printf "INSERT INTO data.load_log (relation, max_bizday, materialized_at, tests_pass, tests_error, status) VALUES ('%s', %s, now(), %s, %s, 'ok');\n" \
      "$_wt" "$_mbsql" "$_wp" "$_we"
  done
  printf 'COMMIT;\n'
}
# 取各关系当前 max(bizday)——**纯 SELECT**（DuckDB 能执行湖视图扫描），输出 `表名=YYYY-MM-DD`
# （无值则 `表名=`）。$1..=关系名（已由调用方做过形状过滤）。
#
# ⚠️ 三条都是真机实证出来的（2026-11-07，issue #1622）：
#   ① **必须带下界字面量**：裸 `max(bizday)` 会 LIST 全部分区（730 天），单表 **>2 分钟不返回**；
#      加 `where bizday >= date '<字面量>'` 后按分区裁剪，30 天窗口实测 **2.4s**（90 天 4.5s）。
#   ② **逐表 fail-soft，不拼一条大 UNION ALL**：只要有一张表报错（如 `stg_lemeng_branch`
#      没有 bizday 列、或某视图暂时读不到），整条 UNION 全灭、23 张表全部落 NULL ——
#      实测就是这样丢了整批水位。逐表跑 ⇒ 坏的那张只丢它自己。
#   ③ 下界取 today−30 天：覆盖所有按日更新的源；更老的源落 NULL = 水位未知（诚实结果，
#      不是错误）。要更宽就改这一个数，代价是线性变慢。
mat_max_bizdays() {
  [ $# -gt 0 ] || return 0
  _lb=$(date -u -d '30 days ago' +%F 2>/dev/null || date -u -v-30d +%F 2>/dev/null || echo '1970-01-01')
  for _t in "$@"; do
    _v=$(mat_psql warehouse -tA -c \
      "select coalesce(max(bizday)::text,'') from staging.${_t} where bizday >= date '${_lb}'" 2>/dev/null \
      | tr -d ' \r\n')
    case "$_v" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
      *) _v='' ;;
    esac
    printf '%s=%s\n' "$_t" "$_v"
  done
}
# 落账执行（复用先例的 docker exec psql 通路；凭据取 pg_duckdb 容器自注入的 env）。
# 问数执行池就是仓 ⇒ data_as_of 与数据查询同池单跳（spec §10.1 为什么写在仓内）。
# psql 失败**只告警不翻车**：退出码契约维持三态（0 / missing_env / dbt_build），成功的物化
# 不因记账失败 retry 整个 build；缺账由 data_as_of 停留旧值暴露（新鲜度未知 ≠ 捏造）。
mat_write_load_log() { # $1=tests_pass $2=tests_error $3..=水位表名
  _wp=$1; _we=$2; shift 2
  # 先纯 SELECT 取回各关系 max(bizday)（湖视图只能读、不能作为 INSERT…SELECT 的源，
  # 见 mat_watermark_sql 头注），再以字面量 INSERT。
  _pairs=$(mat_max_bizdays "$@" | sed '/^$/d')
  if [ -z "$_pairs" ]; then
    # 取不到 ⇒ 退回「表名=空」形态：仍写行（relation 在场、max_bizday NULL = 水位未知），
    # 与「解析不到 PASS/ERROR ⇒ NULL」同一 fail-soft 口径（缺账不如留一条未知）。
    _pairs=$(for _t in "$@"; do printf '%s=\n' "$_t"; done)
  fi
  _wsql="$(mat_load_log_sql)
$(mat_watermark_sql "$_wp" "$_we" $_pairs)"
  mat_psql warehouse -v ON_ERROR_STOP=1 -q -c "$_wsql" \
    || echo "materialize warn: load_log 落账失败（物化本身已成功；data_as_of 将停留旧值，新鲜度面降级）" >&2
}

# 本次**真建成的 table 模型名**（每行一个，去重排序）——从 dbt 输出解析，不猜、不抄名单。
# 行形（真机，含 ANSI 色码）：
#   `<esc>[0m16:56:33  1 of 108 OK created sql table model staging.fct_transfer_line_quality .. [<esc>[32mSELECT 98351<esc>[0m in 129.51s]`
# 只认 `sql table model`：`sql incremental model`（增量档）与 `sql view model`（湖视图）**不算**，
# 它们的落账由各自档位负责。纯函数（只吃文件路径）⇒ materialize.test.sh 抽真函数断言。
mat_built_table_models() { # $1=dbt 输出日志 → 模型名（已剥 `staging.` 前缀）
  sed -n 's/.*OK created sql table model staging\.\([a-z0-9_]*\).*/\1/p' "$1" | LC_ALL=C sort -u
}

# 本轮**真建成**的全部模型（table / incremental / view）——从 dbt 日志抽，不猜名单。
# 用于 hourly 档按车道落账：只给本轮建过的模型的上游 staging 写水位（而不是全域 staging）。
mat_built_models() { # $1=dbt 输出日志
  sed -n 's/.*OK created sql [a-z]* model staging\.\([a-z0-9_]*\).*/\1/p' "$1" | LC_ALL=C sort -u
}

# 本域的 staging 模型名（每行一个）——**从树派生**，不是手写名单。
# 落点两处都扫：`dbt/models/<域>/staging/*.sql` 与域内的客户分叉
# `dbt/models/<域>/customers/<客户>/staging/*.sql`（二维格子，见 dbt/models/README.md）。
# 纯函数（只吃实参、不碰 docker/全局）⇒ materialize.test.sh 抽真函数断言，不复制实现。
mat_domain_staging_models() { # $1=检出根 $2=域
  for _f in "$1/dbt/models/$2"/staging/*.sql "$1/dbt/models/$2"/customers/*/staging/*.sql; do
    [ -f "$_f" ] || continue
    _b=${_f##*/}
    printf '%s\n' "${_b%.sql}"
  done
}

# 本轮建成的模型 → 其**上游 staging 关系**（含自身若是 stg_*）。用于 hourly 档按车道落账：
# 不手抄「域 → staging」映射，而是读 dbt manifest 的 depends_on 图（生成物）⇒ 新模型自动纳入。
# $1=manifest.json；其余=本轮建成的模型名（mat_built_models 的输出）。
# 空输出不是错误（例如只跑了审计、没有可落账的模型），调用方按空集告警即可。
mat_staging_watermarks() {
  _manifest=$1; shift
  [ -f "$_manifest" ] || {
    echo "materialize warn: manifest 缺失 ${_manifest}（无法按本轮模型反推上游 staging）" >&2
    return 0
  }
  python3 - "$_manifest" "$@" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1]))
built = sys.argv[2:]
nodes = manifest.get('nodes', {})
by_name = {}
for n in nodes.values():
    if n.get('resource_type') == 'model':
        by_name.setdefault(n.get('name'), []).append(n)
seen, out = set(), set()
stack = list(built)
while stack:
    name = stack.pop()
    if name in seen:
        continue
    seen.add(name)
    for n in by_name.get(name, []):
        if str(name).startswith('stg_'):
            out.add(name)
        for dep in (n.get('depends_on') or {}).get('nodes') or []:
            dn = nodes.get(dep)
            if dn and dn.get('resource_type') == 'model':
                stack.append(dn.get('name'))
print(' '.join(sorted(out)))
PY
}

# ── 运行时取值（不落盘、不落 argv；stderr 静默 ⇒ 容器不在时值取空、由 mat_require 兜）──
ct_env() {
  docker inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n "s/^$2=//p"
}

# ── 容器模式（Wave 8：平台 scheduler 在容器内执行）────────────────────────────────
# 宿主模式（默认）保持原行为：docker inspect 取凭据、docker exec psql 落账。
# 容器模式：凭据从来进程 env（DATA_WAREHOUSE_URL / DATABASE_URL），落账用镜像内 psql 直连；
# ZOS 三项（桶/区域/端点，非密钥）由 compose env 注入。两种模式**共用同一份 dbt 选择器与
# 落账 SQL**——差异只在「取凭据 / 连库」这两个适配点。
MATERIALIZE_MODE=${MATERIALIZE_MODE:-host}
mat_url_field() { # $1=url $2=user|pass|host
  _r=${1#*://}; _c=${_r%%@*}; _hd=${_r#*@}
  case "$2" in
    user) printf '%s' "${_c%%:*}" ;;
    pass) printf '%s' "${_c#*:}" ;;
    host) printf '%s' "${_hd%%/*}" | sed 's/:.*//' ;;
  esac
}
# 容器模式里 DBT_PASSWORD 可能是 URL 编码态；profiles 用 env_var 直填，这里做最小 %XX 解码。
mat_url_decode() {
  printf '%s' "$1" | sed -e 's/%20/ /g' -e 's/%40/@/g' -e 's/%3A/:/g' -e 's/%2F/\//g'
}
mat_psql() { # $1=warehouse|platform；其余透传给 psql
  _w=$1; shift
  if [ "$MATERIALIZE_MODE" = container ]; then
    # ⚠️ 凭据走 PGPASSWORD 环境变量，**不进 argv**（#2423）：容器内任何进程都能读
    # `/proc/<pid>/cmdline`，把 postgres://user:pass@… 当参数传 psql 等于把密码摊开。
    if [ "$_w" = warehouse ]; then
      _url=${DATA_WAREHOUSE_URL:-}; _u=$UN; _p=$PW; _h=$DBT_HOST_FROM_URL; _d=$DB
    else
      _url=${DATABASE_URL:-}; _u=$PUN; _p=$PPW; _h=$(mat_url_field "$_url" host); _d=$PDB
    fi
    [ -n "$_url" ] || return 1
    _port=$(printf '%s' "${_url#*@}" | sed -n 's#^[^:/]*:\([0-9][0-9]*\)/.*#\1#p')
    PGPASSWORD="$_p" psql -h "$_h" ${_port:+-p "$_port"} -U "$_u" -d "$_d" "$@"
  else
    if [ "$_w" = warehouse ]; then _ct=$PG_CT; _pw=$PW; _u=$UN; _d=$DB
    else _ct=$PLAT_CT; _pw=$PPW; _u=$PUN; _d=$PDB; fi
    docker exec -e PGPASSWORD="$_pw" "$_ct" psql -U "$_u" -d "$_d" "$@"
  fi
}

if [ "$MATERIALIZE_MODE" = container ]; then
  WURL=${DATA_WAREHOUSE_URL:-}
  UN=$(mat_url_field "$WURL" user); PW=$(mat_url_decode "$(mat_url_field "$WURL" pass)")
  DBT_HOST_FROM_URL=$(mat_url_field "$WURL" host); DB=warehouse
  PUN=$(mat_url_field "${DATABASE_URL:-}" user); PPW=$(mat_url_decode "$(mat_url_field "${DATABASE_URL:-}" pass)"); PDB=platform
  ZB=${LEMENG_ZOS_BUCKET:-}; ZR=${LEMENG_ZOS_REGION:-}; ZE=${LEMENG_ZOS_ENDPOINT:-}
else
  PW=$(ct_env "$PG_CT" POSTGRES_PASSWORD); UN=$(ct_env "$PG_CT" POSTGRES_USER); DB=$(ct_env "$PG_CT" POSTGRES_DB)
  ZB=$(ct_env "$CONSOLE_CT" ZOS_BUCKET); ZR=$(ct_env "$CONSOLE_CT" ZOS_REGION); ZE=$(ct_env "$CONSOLE_CT" ZOS_ENDPOINT)
  PPW=$(ct_env "$PLAT_CT" POSTGRES_PASSWORD); PUN=$(ct_env "$PLAT_CT" POSTGRES_USER); PDB=$(ct_env "$PLAT_CT" POSTGRES_DB)
fi

# 守卫比旧 job 命令多 UN/DB/ZR/ZE 四项（有意收紧）：ZE 缺失会静默路由到 AWS 默认端点、
# UN/DB 缺失要等 dbt 连库才炸——四项都属于「晚失败难定位」类，进容器前就该拦下。
mat_require 'POSTGRES_PASSWORD(pg_duckdb)' "$PW" || exit 1
mat_require 'POSTGRES_USER(pg_duckdb)' "$UN" || exit 1
mat_require 'POSTGRES_DB(pg_duckdb)' "$DB" || exit 1
mat_require 'ZOS_BUCKET(console)' "$ZB" || exit 1
mat_require 'ZOS_REGION(console)' "$ZR" || exit 1
mat_require 'ZOS_ENDPOINT(console)' "$ZE" || exit 1
SO=$(mat_psql platform -tAc \
  'select casdoor_org from platform.tenant order by id limit 1' 2>/dev/null | tr -d ' \r\n')
mat_require 'LEMENG_SUBJECT_ORG(platform.tenant 首行)' "$SO" || exit 1
# 🔴 **形状校验（2026-11-21，#2638 的事故换来的）**：`mat_require` 只问「非空」，
#    而这里取值的通路会**把失败文本当值带回来**——某次 `psql` 在容器里不存在时，
#    `docker`/OCI 的报错（`OCI runtime exec failed: … exec: "psql": executable file not found`）
#    从 stdout 漏进变量，`2>/dev/null` 只吞了 stderr ⇒ 报错文本「合法」通过非空校验
#    ⇒ 被 `subject_org()` 烧进 **VIEW 定义**（视图里的字面常量永不自己更新）
#    ⇒ 三个明细视图的 org 全成了那串错误文本，`where org = '<真租户>'` **恒 0 行**（静默）。
#    ⇒ **「非空」不等于「合法」**：org 必须形如 casdoor_org 的标识符。
case "$SO" in
  ''|*[!a-z0-9._-]*)
    echo "MATERIALIZE_FAILED:invalid_subject_org（取到的值不是合法 org：" \
         "\`$(printf '%s' "$SO" | cut -c1-80)\`）—— 常见原因是 platform 库那次查询**本身失败了**" \
         "（容器里没有 psql / 连不上），失败文本被当成值带回来。先验通路：\`mat_psql platform -tAc 'select 1'\`。" >&2
    exit 1
    ;;
esac
# 域身份：本数据面**拥有哪些域**（逗号分隔），dbt 侧按它裁剪物化集（docs/architecture.md §2.5）。
# 值是**部署属性**，不是从容器里取的 ⇒ 由 openship job 的 env 给（job 侧键名同名 DATA_PLANE_DOMAINS）。
# ⚠️ **刻意不给默认值**：给个 `lemeng` 默认会让任何漏配的新面**静默 build 乐檬模型**
#    （反向泄漏，方向与 #729 相反）；给空串则 dbt 侧解析出 0 个模型、退出 0、照打 MATERIALIZE_OK
#    （2026-10-17 实测的假绿）。故这里**空即响亮失败**，宁可停也不猜。
DOMAINS=${DATA_PLANE_DOMAINS:-}
mat_require 'DATA_PLANE_DOMAINS(本数据面拥有的域，逗号分隔；job env 注入)' "$DOMAINS" || exit 1

# profiles.yml 机器本地（不进仓；模板 = 仓内 dbt/profiles.example.yml，纯 env_var() 引用无真值）。
# 缺失时自愈一份（首次部署/检出重建的兜底）；已人工调过的不会被覆盖。
[ -f "$PROFILES_DIR/profiles.yml" ] || {
  echo "profiles.yml 缺失，从 profiles.example.yml 派生（模板纯 env_var 引用，无真值）"
  cp "$R/dbt/profiles.example.yml" "$PROFILES_DIR/profiles.yml"
}

# dbt 的 target/log 走 env（--target-path 不是所有子命令的选项）；容器模式必须可写。
if [ "$MATERIALIZE_MODE" = container ]; then
  export DBT_TARGET_PATH="$TARGET_DIR" DBT_LOG_PATH="$LOG_DIR"
fi
export DBT_HOST="${DBT_HOST_FROM_URL:-pg_duckdb}" DBT_USER="$UN" DBT_PASSWORD="$PW" DBT_DBNAME="$DB"
export LEMENG_ZOS_BUCKET="$ZB" LEMENG_ZOS_REGION="$ZR" LEMENG_ZOS_ENDPOINT="$ZE"
export LEMENG_SUBJECT_ORG="$SO"
export DATA_PLANE_DOMAINS="$DOMAINS"
# 闭窗读（2026-11-08 P0）：tick/hourly 物化排除「今天且 hour >= 当前小时」的分区，
# 避免与 10 分钟 tick 采集抢同一个正在重写的分区（DuckDB ETag）。
export MAT_CLOSED_BEFORE=true

# 物化档位（#1520）：full = 现有逐域全量；tick = 只跑销售明细增量（每 10 分钟档）。
# tick 是**一个具名模型**（不是手抄名单）：默认 fct_retail_sale，口径变更由模型自身表达。
SCOPE=${MATERIALIZE_SCOPE:-full}
TICK_SELECT=${MATERIALIZE_TICK_SELECT:-fct_retail_sale}
TICK_DOMAIN=${MATERIALIZE_TICK_DOMAIN:-lemeng}
# tick 只跑模型 + 它自带的 schema tests；`tests/lemeng/` 下的 singular 重活（audit_*/assert_*）
# 留给全量档（它按 path:tests/lemeng 选）。否则每 10 分钟跑一遍全史对账（实测单条 >90s）。
TICK_EXCLUDE=${MATERIALIZE_TICK_EXCLUDE:-path:tests/lemeng}
# 首次切增量（新增非空代理键等）用：显式 MATERIALIZE_TICK_FULL_REFRESH=1 才 --full-refresh。
TICK_FULL_REFRESH=${MATERIALIZE_TICK_FULL_REFRESH:-}
# 全量档必须**排除** tick 拥有的模型：tick 每 10 分钟 delete+insert 同一张表，
# 与全量档的 10 天 delete+insert 并发写同一张表会冲突（#1520）。
FULL_EXCLUDE=${MATERIALIZE_FULL_EXCLUDE:-fct_retail_sale}
echo "materialize start repo=${R} network=${NETWORK} image=${IMAGE} domains=${DOMAINS} scope=${SCOPE} mode=full_build（本面域内全量，无按需名单，#679）"
# dbt 输出 tee 进临时日志：job 的实时流保持不变，同时留一份可解析的汇总行（Done. PASS=n … ERROR=m）。
# 退出码用 rc 文件带出（POSIX sh 无 pipefail/PIPESTATUS；管道末位是 tee，不能直接判 dbt）。
_WORK=$(mktemp -d "${TMPDIR:-/tmp}/materialize.XXXXXX")
trap 'rm -rf "$_WORK"' EXIT

# ── 水位表清单（全 staging 内含 bizday 列的表）────────────────────────────────────
# 与**域无关**，只点名一次；逐域落账时再按「本域的 staging 模型名」取子集（见下）。
# 点名失败/为空 ⇒ 零水位行 + 告警（新鲜度缺账 ≠ 翻车，data_as_of 停留旧值暴露）。
MAT_TABLES_ALL=$(mat_psql warehouse -tAc \
  "SELECT table_name FROM information_schema.columns WHERE table_schema='staging' AND column_name='bizday' GROUP BY table_name ORDER BY table_name" 2>/dev/null \
  | tr -d '\r' | sed '/^[[:space:]]*$/d' | tr '\n' ' ' || true)
if [ -z "$MAT_TABLES_ALL" ]; then
  echo "materialize warn: 水位表清单为空（staging 无含 bizday 列的表，或点名查询失败）——各域都不写逐表水位，data_as_of 将停留旧值" >&2
fi

# ── backfill 档（2026-11-20，#2493）：一次性有界回填 ─────────────────────────────────────
# 只跑指定的模型（MATERIALIZE_SELECT，空格分隔的 dbt 选择器），窗口由 MATERIALIZE_DBT_VARS
# 传入（'{"bf_from":"...","bf_to":"..."}'，宏见 dbt/macros/backfill_bounds.sql）。
# ⚠️ 不写 load_log：回填的是**旧分区**，不动 max 水位；写了反而会把「当天窗口」的台账冲掉。
# ⚠️ 必须两个 var 都给（护栏在 dbt 侧：backfill_to 与 cutoff_or_backfill 成对）；缺 bf_to
#    等价全史重跑 = 崩溃路径，这里再挡一道。
# ⚠️ 两组 audit 标签**都要**排除（`tag:audit` + `tag:audit_window`，理由同 #2493）：
#    audit 测试是「湖全史复算 vs mart」的对账，分块回填时历史尚未采完，每一块都会红
#    （实测 6 个 audit 失败、22,657/79,596 行差异）。`audit_window` 那组（如
#    audit_lemeng__outbound__net_amount / expense__branch_net / inventory__money /
#    loss__branch_amount / member__branch_vip_nums）在本档同样走全史——本档不设
#    AUDIT_WINDOW_START ⇒ 宏回落 1900 起、全史 glob（见 dbt/macros/window_read_parquet.sql）。
#    dbt build 随之跳过下游 fct_outbound_region 并判 dbt_build 失败。
#    17 块采完后统一跑全史审计（#2493）。
#    grain/not_null 等 schema 测试不在 audit 标签下，仍随本档执行（假绿防护照旧）。
if [ "$SCOPE" = backfill ]; then
  _log="$_WORK/dbt.backfill.log"
  _rc="$_WORK/dbt.backfill.rc"
  if [ -z "${MATERIALIZE_SELECT:-}" ] || [ -z "${MATERIALIZE_DBT_VARS:-}" ]; then
    echo "MATERIALIZE_FAILED:noop（backfill 档必须同时给 MATERIALIZE_SELECT 与 MATERIALIZE_DBT_VARS，见 macros/backfill_bounds.sql）" >&2
    exit 2
  fi
  case "$MATERIALIZE_DBT_VARS" in
    *bf_from*) ;;
    *) echo "MATERIALIZE_FAILED:noop（MATERIALIZE_DBT_VARS 缺 bf_from）" >&2; exit 2 ;;
  esac
  case "$MATERIALIZE_DBT_VARS" in
    *bf_to*) ;;
    *) echo "MATERIALIZE_FAILED:noop（MATERIALIZE_DBT_VARS 缺 bf_to——只压下界=全史重跑=崩溃路径）" >&2; exit 2 ;;
  esac
  # 整表重建（可选，默认关；2026-12-02，#3018）：只给「键里带派生维度 ⇒ 历史一变旧行就删不掉」的
  # 增量模型用（`fct_outbound_region` 把战区桶放进了 unique_key，delete+insert 命不中旧键）。
  # **只允许单个模型**：对多模型选择器做 full-refresh 等于全史重跑（backfill_bounds.sql 头注：
  # 会打崩 pg_duckdb）。分块重述由 `data.mart_restate` 逐块调本档完成，不走这里。
  case "${MATERIALIZE_FULL_REFRESH:-}" in
    '') _BFR='' ;;
    1)
      if printf '%s' "$MATERIALIZE_SELECT" | grep -Eq '[+*[:space:]]'; then
        echo "MATERIALIZE_FAILED:noop（MATERIALIZE_FULL_REFRESH 只允许单个模型，不许带 + / * / 空格：${MATERIALIZE_SELECT}）" >&2
        exit 2
      fi
      _BFR=--full-refresh ;;
    *) echo "MATERIALIZE_FAILED:noop（MATERIALIZE_FULL_REFRESH 只认空或 1）" >&2; exit 2 ;;
  esac
  echo "── backfill: select=${MATERIALIZE_SELECT} vars=${MATERIALIZE_DBT_VARS}${_BFR:+ full-refresh} ──"
  # 退出码用 rc 文件带出（POSIX sh 无 pipefail/PIPESTATUS；与 tables 档同一手法）。
  ( if mat_dbt $(mat_dbt_args) --select "$MATERIALIZE_SELECT" $_BFR --exclude tag:audit --exclude tag:audit_window --vars "$MATERIALIZE_DBT_VARS" 2>&1; then
      echo 0 >"$_rc"
    else
      echo $? >"$_rc"
    fi ) | tee -a "$_log"
  _rcv=$(cat "$_rc")
  # ⚠️ 假绿防护（2026-11-20 实测踩坑）：选择器没匹配到任何节点时 dbt **退出码是 0**，
  # 只在日志里打 "Nothing to do"——不拦就是空转绿（同 duckle「ok ≠ 求过值」教训）。
  # backfill 的判据：没有 "Nothing to do"，且汇总行 PASS>0（本档至少要建成模型节点）。
  if grep -q 'Nothing to do' "$_log"; then
    echo "MATERIALIZE_FAILED:noop（backfill 选择器未匹配到节点：${MATERIALIZE_SELECT}）" >&2
    exit 1
  fi
  _bf_pass="$(sed -n 's/.*PASS=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)"
  if [ -z "${_bf_pass}" ] || [ "${_bf_pass}" = "0" ]; then
    echo "MATERIALIZE_FAILED:noop（backfill 无 PASS 汇总行）" >&2
    exit 1
  fi
  if [ "$_rcv" = 0 ]; then
    echo "MATERIALIZE_OK scope=backfill select=${MATERIALIZE_SELECT} pass=${_bf_pass}"
  else
    echo "MATERIALIZE_FAILED:dbt_build（backfill）" >&2
    exit 1
  fi
  exit 0
fi

# ── tables 档（2026-11-08，#1679 连带）：table 物化模型每日重建 ──────────────────────────
# 为什么单列一档：小时档只跑 `config.materialized:incremental`，**table 模型不重建**；全量档
# 又因 14:24 OOM 停用 ⇒ `recon_run`/`recon_break`（口径对账台账）与一批 dim/fct table 自
# 2026-11-04 起停更（数据面探活 `recon_ledger_cover` 长期 ERR，就是这条欠账）。
# table 模型总量可控（最重 stg_lemeng_item 1.8M 行、fct_contribution 111k），夜间窗口单跑一轮
# 即可，**不必**把停用的全量档拉起来（那档还会连带跑全史 audit，正是当初 OOM 的来源）。
# 选择器是**交集**（逗号）：`config.materialized:table,path:models/<域>` —— 只本域的 table 模型；
# **并上** `config.materialized:seed`（空格 = 并集）：2026-11-11 真机实测——tables 档原先不含种子，
# 新加的 seed（dim_category_group_map）永远建不出来，依赖它的模型直接
# `relation "staging.dim_category_group_map" does not exist` ⇒ 整档红。种子是全域共享的 7 个小
# CSV（全量刷新、幂等），夜间顺带走一遍代价可忽略；这样「新 seed 落地」不再依赖已停用的全量档。
TABLES_DOMAIN=${MATERIALIZE_TABLES_DOMAIN:-lemeng}
if [ "$SCOPE" = tables ]; then
  echo "── tables: config.materialized:table + seeds（domain=${TABLES_DOMAIN}；夜间窗口）──"
  _log="$_WORK/dbt.tables.log"
  _rc="$_WORK/dbt.tables.rc"
  # ── 节点级重试（2026-11-15，同 hourly #1621 的口径）─────────────────────────────────
  # 为什么必须节点级：tables 档白天跑（CST 10:25），命中的是 tick 每 10 分钟重写一次的
  # **今天 hour= 活分区**；DuckDB 的 ETag 校验在读取途中发现文件换版 ⇒ 单个节点
  # `Database Error: ETag ... was initially X and now returned Y`。
  # 2026-11-15 实测：158 节点里 135 通过、2 个失败；job 级整轮重试跑了 79 分钟，
  # 第 2 轮又只死在同一个竞态上（`fct_retail_comparable_growth`），整轮白跑。
  # ⇒ 失败节点**原地重跑**（几秒收敛），最多 3 轮；收敛判据是「没有失败节点」而不是退出码。
  # ⚠️ 视图里 `bizday` 是 `r['bizday']::date`（CAST 之后），hive 分区裁剪失效 ⇒
  #   模型侧的「闭窗读」只能少读行、拦不住文件被打开，故无法从根上消除竞态，只能重试。
  # 🔴 **视图必须进这一档（2026-11-21，#2638）**：视图的 `org` 是**创建时算好的字面常量**
  #    （`subject_org()`），一旦创建就永不自己更新。而 tick/hourly 都是窄选择、全量档已停用
  #    ⇒ 视图曾**长期无人重建**，把一次污染值（错误文本当 org）永久冻在里面，
  #    导致 `where org='<真租户>'` 恒 0 行（静默）。CREATE VIEW 很轻，夜间顺带重建是零成本。
  # ⚠️ `staging/` 必须**显式**列（2026-11-25 #2815 实测）：`config.materialized:table,path:models/<域>`
  #    这个联合选择器**不含** staging 视图（容器内 `dbt ls` 实测 count=0）⇒ 热层三腿的 view
  #    长期没被重建，生产一直读旧两腿版。`views/` 目录也要保留（vw_* 另有用途）。
  # 选择器可被 env 覆盖（#2674 拆档）：全史 CTAS 模型（recon 家族 / swap_offset）单轮 ~11 分钟，
  # 与大部队同档会把 90 分钟上限打满 ⇒ 拆成两个 job 各自跑。默认值与拆档前逐字一致。
  _select="${MATERIALIZE_TABLES_SELECT:-config.materialized:table,path:models/$TABLES_DOMAIN config.materialized:seed path:models/$TABLES_DOMAIN/views path:models/$TABLES_DOMAIN/staging}"
  _excl="--exclude path:tests/$TABLES_DOMAIN --exclude tag:audit"
  # 额外排除（空白分隔的节点名）；空 = 不排除。只作用于**首轮**——重试轮用失败节点名单。
  for _m in ${MATERIALIZE_TABLES_EXCLUDE:-}; do _excl="$_excl --exclude $_m"; done
  _attempt=1
  _sum_pass=''
  _sum_err=''
  while :; do
    ( if DATA_PLANE_DOMAINS="$TABLES_DOMAIN" mat_dbt $(mat_dbt_args) \
        --select "$_select" $_excl 2>&1; then
      echo 0 >"$_rc"
    else
      echo $? >"$_rc"
    fi ) | tee -a "$_log"
    if [ -z "$_sum_pass" ]; then
      # 落账用**首轮全量**的汇总行（重试轮的汇总只含失败节点，会少报）
      _sum_pass="$(sed -n 's/.*PASS=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)"
      _sum_err="$(sed -n 's/.*ERROR=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)"
    fi
    _failed="$(mat_retry_nodes "$_rc" "$_select")"
    if [ -z "$_failed" ]; then
      [ "$(cat "$_rc")" = 0 ] && break
      # 退出码非 0 但解析不出失败节点（run_results 缺失/形状变了/是别人的）⇒ 不猜，直接判失败
      echo "MATERIALIZE_FAILED:dbt_build（tables ${TABLES_DOMAIN}：退出码非 0 且解析不出失败节点）" >&2
      exit 1
    fi
    if [ "$_attempt" -ge 3 ]; then
      echo "MATERIALIZE_FAILED:dbt_build（tables ${TABLES_DOMAIN}：失败节点重试 ${_attempt} 轮仍有：${_failed}）" >&2
      exit 1
    fi
    _attempt=$((_attempt + 1))
    echo "── tables 重试第 ${_attempt} 轮（仅失败节点）：${_failed} ──"
    _select="$_failed"
    _excl=''
  done
  if ! mat_log_has_build "$_log"; then
    echo "MATERIALIZE_FAILED:noop（tables 选择器没有匹配到可建节点，或输出缺 PASS= 汇总行）" >&2
    exit 1
  fi
  # 落账对象 = **本次真建成的 table 模型**（从 dbt 输出里抽），不是 `models/<域>/staging/*.sql`
  # 的文件名清单——后者是「源 staging」，而 tables 档建的是 fct_*/dim_* 那 16 个 table 模型
  # （落 schema staging）。2026-11-09 实测：用文件清单落账 ⇒ load_log 里只有 `stg_*` 行，
  # 「16 个 table 模型的新鲜度」在 load_log 里**永远查不到**（探活看不见自己的债）。
  _tables=''
  for _m in $(mat_built_table_models "$_log"); do
    case " ${MAT_TABLES_ALL} " in *" ${_m} "*) _tables="${_tables} ${_m}";; esac
  done
  if [ -z "$_tables" ]; then
    echo "materialize warn: tables 档没有可落账的表（dbt 输出里没有建成的 table 模型？）" >&2
  else
    # PASS 取首轮全量、ERROR 固定 0：走到这里说明重试后已无失败节点（仍有则上面已 exit 1），
    # 首轮汇总里的 ERROR 会误导「本轮还有红」。
    mat_write_load_log "${_sum_pass:-0}" 0 $_tables
  fi
  echo "MATERIALIZE_OK scope=tables"
  exit 0
fi

# ── tick 档（#1520）：只跑销售明细增量，供 openship job 每 10 分钟调用 ─────────────────
# 为什么单独一档：10 分钟一次全量重建物理上不可能（单轮 45–120 分钟）；增量后单表只重算
# 最近 10 天。选择器是**一个具名模型**（fct_retail_sale），不是按域全量；上游 staging 已是 view
# （2026-11-02 #1275），无需重建。水位照写 `data.load_log`（relation=fct_retail_sale），
# 新鲜度面与全量档同源。
if [ "$SCOPE" = tick ]; then
  # 车道事实源（A1）：registry 传 MATERIALIZE_LANE=retail_10m，模型清单从 data-lanes.json 解析。
  if [ -n "${MATERIALIZE_LANE:-}" ]; then
    TICK_SELECT=$(mat_lane_select "$MATERIALIZE_LANE") || {
      echo "MATERIALIZE_FAILED:bad_lane（MATERIALIZE_LANE=${MATERIALIZE_LANE}）" >&2
      exit 1
    }
  fi
  echo "── tick: ${TICK_SELECT}（domain=${TICK_DOMAIN}${TICK_FULL_REFRESH:+ full-refresh}）──"
  _log="$_WORK/dbt.tick.log"
  _rc="$_WORK/dbt.tick.rc"
  # 首次切增量（模型新增非空代理键等）需要一次 --full-refresh；由 env 显式开启，
  # **不设默认**——默认开会让每次 tick 都全量重建（慢且吃内存）。
  if [ -n "$TICK_FULL_REFRESH" ]; then _TFR=--full-refresh; else _TFR=''; fi
  ( if DATA_PLANE_DOMAINS="$TICK_DOMAIN" mat_dbt $(mat_dbt_args) $_TFR --select "$TICK_SELECT" --exclude "$TICK_EXCLUDE" 2>&1; then
    echo 0 >"$_rc"
  else
    echo $? >"$_rc"
  fi ) | tee "$_log"
  if [ "$(cat "$_rc")" != 0 ]; then
    echo "MATERIALIZE_FAILED:dbt_build（tick ${TICK_SELECT}）；retry 由 openship job 配置承担" >&2
    exit 1
  fi
  if ! mat_log_has_build "$_log"; then
    echo "MATERIALIZE_FAILED:noop（tick ${TICK_SELECT} 的 dbt 空跑：选择器没有匹配到可建节点，或输出缺 PASS= 汇总行）" >&2
    exit 1
  fi
  mat_write_load_log \
    "$(sed -n 's/.*PASS=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)" \
    "$(sed -n 's/.*ERROR=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)" \
    "$TICK_SELECT"
  echo "MATERIALIZE_OK scope=tick"
  exit 0
fi

# ── audit 档（#1614/#1619）：全史对账单独每日跑，不再拖慢每轮 build ─────────────────────
# 为什么分档：`audit_*` 每条都**独立全史复算**（read_parquet 扫 730 天），30 条串行
# 占 60+ 分钟；全量档已排除 audit 两档 tag，把全史对账降为每日一次（本档），
# 每轮 build 只留 schema tests + 便宜的 assert_*（粒度/键唯一）。
# 口径不变：audit 的 SQL 一个字没改，只是换了执行频次。
# tag 语义（#1619）：`tag:audit` = 只属每日全史档的对账；`tag:audit_window` = 每小时档
# 的十条核心对账（**不带** tag:audit，否则 hourly 档没法用 `--exclude tag:audit` 把它们
# 和被 eager 间选拖进来的 46 条全史对账一起减掉——真机实测 133 节点里混进了全史档）。
# 本档用并集把两档**都**全史跑一遍（窗口对账的 env 未设 = 全史，覆盖不变）。
# 投一行审计探针（#3202）：check = `dbt_audit:<段名>`，段名由 job env 给
# （MATERIALIZE_AUDIT_NAME，缺省 audit）。**永不改变判定**：投递失败只打 stderr 留痕，
# 由 job 状态继续承载红绿（两层都要可见）。
audit_emit() { # $1=OK|ERR $2=detail
  _self_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  _emitter="${_self_dir}/../probe-emit.mjs"
  if ! command -v node >/dev/null 2>&1; then
    echo "AUDIT_PROBE_SKIPPED:no-node（判据本身不受影响）" >&2
    return 0
  fi
  if [ ! -f "$_emitter" ]; then
    echo "AUDIT_PROBE_SKIPPED:no-emitter（找不到 ${_emitter}）" >&2
    return 0
  fi
  node "$_emitter" "dbt_audit:${MATERIALIZE_AUDIT_NAME:-audit}" "$1" "$2" \
    || echo "AUDIT_PROBE_FAILED（投递失败，判据本身不受影响）" >&2
}

# ── audit 档的判据面（纯函数，materialize.test.sh 从这里抽）──────────────────────────
# 汇总行（`Done. PASS=97 WARN=2 ERROR=2 SKIP=0 TOTAL=101`）→ 去掉时间戳前缀后的尾巴。
audit_summary() { grep -aE 'Done\. PASS=' "$1" 2>/dev/null | tail -1 | sed -E 's/^.*Done\. //'; }
# 失败/出错的测试名（去重，空格分隔）。
audit_failed_tests() {
  grep -aE '(Failure in test|Database Error in test) ' "$1" 2>/dev/null \
    | grep -oE 'audit_[a-z0-9_]+' | sort -u | tr '\n' ' '
}
# 空转判据（#3202 + #3246）：dbt 在选择器匹配 0 节点时 **退出 0** 并打印 `Nothing to do`，
# 旧行为会照打 MATERIALIZE_OK —— 「绿着但一个审计都没跑」。返回 0 = 真空转。
# 三种空转形态都要拦：① 日志含 `Nothing to do`；② 没有 `Done. PASS=` 汇总行；
# ③ 汇总行 PASS=0（如 `Done. PASS=0 WARN=0 ERROR=0 SKIP=0 TOTAL=0`）——只有 Done 行还不够，
# 跟 backfill 档同一口径：PASS 必须是 >0 的整数才算真跑了审计。
audit_is_noop() {
  grep -q 'Nothing to do' "$1" 2>/dev/null && return 0
  _asum=$(grep -aE 'Done\. PASS=' "$1" 2>/dev/null | tail -n 1)
  [ -n "$_asum" ] || return 0
  _apass=$(printf '%s\n' "$_asum" | sed -n 's/.*PASS=\([0-9][0-9]*\).*/\1/p')
  [ -n "$_apass" ] || return 0
  [ "$_apass" -gt 0 ] 2>/dev/null && return 1
  return 0
}

if [ "$SCOPE" = audit ]; then
  # 分段（2026-11-09，issue #1697）：56 条全史对账 > openship 单命令 **90 分钟硬上限**（实测
  # `Command timed out after 5400000ms`；job 自身 timeout 设 4h 也压不过这个上限）⇒ 必须拆成
  # 多个 job 各跑一段。段选择器由 job env 给（`MATERIALIZE_AUDIT_SELECT`，dbt 选择语法），
  # 缺省仍是两档并集 —— 与旧行为逐字等价，不改变任何单条口径。
  # 为什么不用 `--threads >1` 提速：每连接一个 DuckDB 实例（各 1536MB），2 线程实测 postmaster
  # 反复 `terminating any other active server processes`（issue #1157，PASS=12 ERROR=41）。
  _sel=${MATERIALIZE_AUDIT_SELECT:-'tag:audit tag:audit_window'}
  # 窗口对账档（MATERIALIZE_AUDIT_WINDOW=1）：给「增量 mart 支撑的对账」传 today−10 窗口。
  # 为什么必须分档：全史比对增量 mart 会在**更老的分区**上假红——mart 只重建 max(bizday)−10
  # 之后的分区，更老的是建表时快照，湖被重述后不跟。2026-11-09 实测（56 条全史跑完，
  # 114 分钟）：45 PASS / 11 FAIL，**11 条 FAIL 全部是增量 mart 支撑的**（net_sales 216、
  # sales 216、order_count 216、inventory 21.5 万……），table 模型支撑的 14 条全绿。
  if [ "${MATERIALIZE_AUDIT_WINDOW:-}" = 1 ] && [ "${MATERIALIZE_AUDIT_MONTH:-}" = 1 ]; then
    echo "materialize: MATERIALIZE_AUDIT_WINDOW 与 MATERIALIZE_AUDIT_MONTH 不能同时开（日窗口/月窗口二选一）" >&2
    exit 1
  fi
  if [ "${MATERIALIZE_AUDIT_WINDOW:-}" = 1 ]; then
    _win=$(audit_window_pair)
    AUDIT_WINDOW_START=${_win%% *}
    AUDIT_WINDOW_PATTERNS=${_win#* }
    export AUDIT_WINDOW_START AUDIT_WINDOW_PATTERNS
    echo "── audit(window): start=${AUDIT_WINDOW_START} glob=${AUDIT_WINDOW_PATTERNS} ──"
  fi
  # 月度族（MATERIALIZE_AUDIT_MONTH=1）：grain=月的被审 mart 专用（#3038）。窗口 = 最后一个
  # 已封版月；路径裁剪只开该月 parquet。窗口天数与日窗口族无关，故不动 lookback 门禁。
  if [ "${MATERIALIZE_AUDIT_MONTH:-}" = 1 ]; then
    _win=$(audit_month_pair)
    AUDIT_WINDOW_START=${_win%% *}
    AUDIT_WINDOW_PATTERNS=${_win#* }
    export AUDIT_WINDOW_START AUDIT_WINDOW_PATTERNS
    echo "── audit(month): start=${AUDIT_WINDOW_START} glob=${AUDIT_WINDOW_PATTERNS} ──"
  fi
  echo "── audit: select=${_sel}（全史对账；分段 job）──"
  _log="$_WORK/dbt.audit.log"
  _rc="$_WORK/dbt.audit.rc"
  ( if DATA_PLANE_DOMAINS="$TICK_DOMAIN" mat_dbt test --profiles-dir "$(mat_profiles_dir)" --threads 1 --select "$_sel" 2>&1; then
    echo 0 >"$_rc"
  else
    echo $? >"$_rc"
  fi ) | tee "$_log"
  _rcv=$(cat "$_rc")
  # 空转判红（#3202/#3246）：选择器匹配 0 节点 / 未产出 Done. 行 / PASS=0 ⇒ 一个审计都没跑，不许报 OK。
  if audit_is_noop "$_log"; then
    echo "MATERIALIZE_FAILED:noop（audit 选择器匹配 0 节点、未产出 Done. 行或 PASS=0：${_sel}）" >&2
    audit_emit ERR "noop: selector matched no nodes or PASS=0 (${_sel})"
    exit 1
  fi
  if [ "$_rcv" != 0 ]; then
    _failed=$(audit_failed_tests "$_log")
    echo "MATERIALIZE_FAILED:dbt_build（audit 全史对账）；retry 由 openship job 配置承担" >&2
    # 判红行投 OO（#3202）：审计失败此前只体现在 job 状态，企微收不到（红了 3 天零告警）。
    audit_emit ERR "failed: ${_failed:-（未解析到测试名）}｜$(audit_summary "$_log")"
    exit 1
  fi
  audit_emit OK "$(audit_summary "$_log")"
  echo "MATERIALIZE_OK scope=audit"
  exit 0
fi

# ── hourly 档（#1614/#1619）：增量模型 + 核心窗口 audit（每小时）──────────────────────
# 只跑 `config.materialized:incremental`（不碰全量 table / staging 视图测试 / 全史 audit），
# 并给**核心 audit**（tag:audit_window）传「月段字符类」窗口：`2026-10-3[0-1],2026-11-0[1-6]`。
# 实测（2026-11-07）：单串字符类 day 1.07s / hour 5.66s；按天 union 32 次读 = 219s+（比全史还慢）。
# ⇒ 窗口必须体现在**路径**上，且每个月段只发一次 read_parquet。
# ⚠️ 选择器语义（2026-11-07 真机 dbt ls 实证，dbt 1.9.1）：
#   · 逗号**不是**并集——`tag:audit,tag:audit_window` 是一个字面 criterion，匹配不到
#     任何节点（select 侧直接报「selection criterion does not match any nodes」）；
#     并集 = **空格**（同 mat_dbt_select 三段式先例）或重复 flag。
#   · `--exclude fct_retail_sale` 会**级联**删掉依赖它的 test——net_sales 对账
#     （ref fct_retail_sale）在本档被一并排除 ⇒ hourly 实际跑 **9 条**窗口对账；
#     retail 域的小时级新鲜度由 net_quantity（读同一份湖）覆盖，net_sales 走每日全史档。
#   · 不加 `--exclude tag:audit` 也不行：dbt build 的 **eager 间选**会把 ref() 了被选
#     模型的 singular test 全部拖进来（实测 133/147 节点混进 46 条全史对账）。
#   · 十条窗口对账因此**不带** tag:audit（带了两挡的排除法就不成立），每日档用并集收它们。
if [ "$SCOPE" = hourly ]; then
  # 窗口 = **增量 lookback 窗口**（today−10 .. 昨天），不是月初（2026-11-07 真机实证）：
  #   增量 mart 只重建 `max(bizday)−10` 之后的分区，更老的列是**建表当时的快照**——源头若
  #   事后重述/重采，mart 不会跟着变。audit 窗口若比这更宽，那些老分区必然「湖新 mart 旧」
  #   假红（实测 transfer 2260 条差异 **全部** 落在 10-01..10-27，无一在 10 天内）。
  #   小时对账的语义就是「验本轮刚重建的那部分」，全史由每日 09:00 的全史 audit job 负责。
  #   9 张被审 mart 的 lookback 实测都是 10（见各模型 incremental_cutoff(10)）。
  # 路径 glob 仍用「上月+本月」融合字符类（粗过滤，够覆盖 10 天窗口的两个月边界）。
  _win=$(audit_window_pair)
  AUDIT_WINDOW_START=${_win%% *}
  AUDIT_WINDOW_PATTERNS=${_win#* }
  export AUDIT_WINDOW_START AUDIT_WINDOW_PATTERNS
  # 车道事实源（A1/A3）：registry 传 MATERIALIZE_LANE=nonretail_1h.<domain>，模型清单从
  # data-lanes.json 解析；也支持 MATERIALIZE_HOURLY_SELECT 直接覆盖（调试/灰度用）。
  # 未指定时保持旧行为：全部 incremental + 9 条窗口对账 + stg_lemeng_branch。
  # `stg_lemeng_branch` 进小时档（2026-11-08 战区变更事故）：它是 **table 模型**，原先只有全量档
  # 才重建 ⇒ 源端改了门店战区后，stg 一直是旧值，而审计**直读湖**（最新 snapshot）⇒ 每轮 20 行
  # 假红，且 mart 侧继续按旧战区落行。门店维只有几百行，小时重建成本可忽略；dbt 按 DAG 先建 stg
  # 再建增量 mart，所以同一轮里 mart 就能吃到新维表。
  if [ -n "${MATERIALIZE_LANE:-}" ]; then
    _select=$(mat_lane_select "$MATERIALIZE_LANE") || {
      echo "MATERIALIZE_FAILED:bad_lane（MATERIALIZE_LANE=${MATERIALIZE_LANE}）" >&2
      exit 1
    }
    # **同域分块**（B2，2026-11-25）：一个域的模型可以拆成多条 job 跑，块内仍用显式模型名收窄。
    # 为什么保留 MATERIALIZE_LANE 而不是只传 SELECT：排除集（`--exclude tag:audit[_window]`）
    # 只在线道分支里加——走 SELECT 分支会把窗口审计的 singular test 一起拖进来（eager 间选），
    # 那正是 #2456 的 600 行差异把整轮域 build 判失败的原因。
    if [ -n "${MATERIALIZE_HOURLY_SELECT:-}" ]; then
      _select="$MATERIALIZE_HOURLY_SELECT"
    fi



  elif [ -n "${MATERIALIZE_HOURLY_SELECT:-}" ]; then
    _select="$MATERIALIZE_HOURLY_SELECT"
  else
    _select="config.materialized:incremental tag:audit_window stg_lemeng_branch"
  fi
  echo "── hourly: select=${_select}（start=${AUDIT_WINDOW_START} lookback-glob=${AUDIT_WINDOW_PATTERNS}）──"
  _log="$_WORK/dbt.hourly.log"
  _rc="$_WORK/dbt.hourly.rc"
  # ── 节点级重试（2026-11-07，issue #1621）─────────────────────────────────────────
  # 物化读**活湖**：零售采集每 10 分钟重写「当前小时 + 上一小时」，DuckDB 的 ETag 校验在读取
  # 途中发现文件换版 ⇒ **整个节点** Database Error。实测单轮 107/108 通过、失败随手落在不同节点
  # （item_sale / retail_quantity / inventory audit 都中过枪）。
  # job 级重跑要重跑整轮 8 分钟；这里只从 `run_results.json` 取**失败节点**重跑，几秒收敛。
  # ⚠️ 收敛判据是「没有失败节点」而不是「退出 0」：dbt 的 warn（test 软失败）不该触发重跑。
  _attempt=1
  while :; do
    if [ "$_attempt" = 1 ]; then
      # 车道 job 只建模型 + schema test；窗口审计由独立 audit job 跑（tag:audit_window）。
      # 否则一个审计红会把整轮域 build 判失败、连带 load_log 不落账（2026-11-25 实测：
      # audit_lemeng__outbound__net_amount 600 行差异把 17 个增量全判失败）。
      if [ -n "${MATERIALIZE_LANE:-}" ]; then
        _excl="--exclude tag:audit --exclude tag:audit_window --exclude fct_retail_sale"
      else
        _excl="--exclude tag:audit --exclude fct_retail_sale"
      fi
    else
      _excl=''
    fi
    ( if DATA_PLANE_DOMAINS="$TICK_DOMAIN" mat_dbt $(mat_dbt_args) --select "$_select" $_excl 2>&1; then
      echo 0 >"$_rc"
    else
      echo $? >"$_rc"
    fi ) | tee -a "$_log"
    _failed="$(mat_retry_nodes "$_rc" "$_select")"
    if [ -z "$_failed" ]; then
      [ "$(cat "$_rc")" = 0 ] && break
      # 退出码非 0 但解析不出失败节点（run_results 缺失/形状变了/是别人的）⇒ 不猜，直接判失败
      echo "MATERIALIZE_FAILED:dbt_build（hourly：退出码非 0 且解析不出失败节点）" >&2
      exit 1
    fi
    if [ "$_attempt" -ge 3 ]; then
      echo "MATERIALIZE_FAILED:dbt_build（hourly：失败节点重试 ${_attempt} 轮仍有：${_failed}）" >&2
      exit 1
    fi
    _attempt=$((_attempt + 1))
    echo "── hourly 重试第 ${_attempt} 轮（仅失败节点）：${_failed} ──"
    _select="$_failed"
  done
  if ! mat_log_has_build "$_log"; then
    echo "MATERIALIZE_OK scope=hourly noop（选择器没有匹配到任何节点）"
    exit 0
  fi
  # ── 水位落账（2026-11-07 补漏，真机实证）─────────────────────────────────────────
  # 不落账的后果：`freshness_relations` 读的是 `stg_lemeng_*` 的 max_bizday，
  # 而 full 档停用后**只有 tick 档写过 `fct_retail_sale`** ⇒ 其余 relation 的 data_as_of
  # 停在 full 档停用那天（实测 load_log 里 12 行全是 fct_retail_sale）⇒ 新鲜度面全面失真。
  # 只在本轮**构建成功**后落账（失败不写 = 不假报新鲜）。
  # 表集 = 本轮**真建成**模型的上游 staging（manifest DAG 反推）——按车道/审计 job 收窄；
  # 旧的「写全域 staging」会让域 job 把别的域也标成新鲜（data_as_of 假新鲜）。
  _tables=''
  for _m in $(mat_staging_watermarks "$(mat_target_dir)/manifest.json" $(mat_built_models "$_log")); do
    case " ${MAT_TABLES_ALL} " in *" ${_m} "*) _tables="${_tables} ${_m}";; esac
  done
  if [ -z "$_tables" ]; then
    echo "materialize warn: hourly 档没有可落账的表（本域 staging 无含 bizday 列的表？）" >&2
  else
    mat_write_load_log \
      "$(sed -n 's/.*PASS=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)" \
      "$(sed -n 's/.*ERROR=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)" \
      $_tables
  fi
  echo "MATERIALIZE_OK scope=hourly"
  exit 0
fi

# ── 逐域 build + 逐域落账（拆爆炸半径，2026-10-17）────────────────────────────────
# 为什么逐域：`data.load_log` 是**全部** relation 新鲜度的单一水位来源，而 dbt 一旦红就整体
# exit 1 ⇒ **一个模型红会让所有 relation 的 data_as_of 一起停**（2026-10-17 一天内实测两次：
# #833 与 #834 各自新增的 audit 各红一次，每次都冻结全量）。逐域跑之后，红的那个域不落账、
# 其余域照常落账 ⇒ 故障面收窄到该域。
# ⚠️ 仍然**不是**按需名单（#679）：命令还是 `build`，选择器三段全从域身份 + 目录树派生
#    （见 `mat_dbt_select`），域裁剪的第一道仍由
#    `dbt_project.yml` 的按路径 `+enabled` 表达，本脚本**不持任何模型名单** —— 它只是把域身份
#    从「一串」收成「一个」逐次喂进去（同一个变量，值域收窄）。
# PASS/ERROR 取该域日志的汇总行（sed 贪婪匹配取该行最后一个 PASS=/ERROR=，行级结果
# `[PASS in 0.1s]` 无等号不会误中）；解析不到 ⇒ 水位行带 NULL，照常落账。
_FAILED_DOMAINS=''
_NOOP_DOMAINS=''
_OK_DOMAINS=''
for _d in $(printf '%s' "$DOMAINS" | tr ',' ' '); do
  [ -n "$_d" ] || continue
  echo "── domain ${_d} ──"
  _log="$_WORK/dbt.${_d}.log"
  _rc="$_WORK/dbt.${_d}.rc"
  # 逐命令 env 赋值 ⇒ docker CLI 只看到这一个域，`-e DATA_PLANE_DOMAINS` 透传的就是它。
  # `--exclude`：全量档不写 tick 拥有的模型（见 FULL_EXCLUDE 注释）。
  if [ -n "$FULL_EXCLUDE" ]; then _EXC="--exclude ${FULL_EXCLUDE}"; else _EXC=''; fi
  ( if DATA_PLANE_DOMAINS="$_d" mat_dbt $(mat_dbt_args) --select "$(mat_dbt_select "$_d")" ${_EXC} --exclude 'tag:audit tag:audit_window' 2>&1; then
    echo 0 >"$_rc"
  else
    echo $? >"$_rc"
  fi ) | tee "$_log"
  if [ "$(cat "$_rc")" != 0 ]; then
    _FAILED_DOMAINS="${_FAILED_DOMAINS} ${_d}"
    echo "materialize warn: 域 ${_d} 的 dbt 非零退出 ⇒ **本域不落账**（其余域继续，不被拖停）" >&2
    continue
  fi
  # #1537：退出 0 也可能是空跑（`Nothing to do.` / 无 PASS 汇总）⇒ 不落账、判 noop。
  if ! mat_log_has_build "$_log"; then
    _NOOP_DOMAINS="${_NOOP_DOMAINS} ${_d}"
    echo "materialize warn: 域 ${_d} 的 dbt 空跑（无 PASS= 汇总行或 Nothing to do）⇒ **本域不落账**，判 MATERIALIZE_FAILED:noop" >&2
    continue
  fi
  # 本域要落账的表 = 「全 bizday 表」∩「本域的 staging 模型名」。
  # 模型名从**树**派生（`mat_domain_staging_models`）而不是手写：与 `+enabled` 同源同一棵树
  # ⇒ 新增模型自动纳入，不存在「名单没跟」的静默面（#679 的病）。
  _tables=''
  for _m in $(mat_domain_staging_models "$R" "$_d"); do
    # 全量档排除了 tick 拥有的模型 ⇒ 不能给它写水位（否则 data_as_of 假前进）。
    [ -n "$FULL_EXCLUDE" ] && [ "$_m" = "$FULL_EXCLUDE" ] && continue
    case " ${MAT_TABLES_ALL} " in *" ${_m} "*) _tables="${_tables} ${_m}";; esac
  done
  if [ -z "$_tables" ]; then
    echo "materialize warn: 域 ${_d} 没有可落账的表（本域 staging 无含 bizday 列的表？）——本域零水位行" >&2
  fi
  mat_write_load_log \
    "$(sed -n 's/.*PASS=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)" \
    "$(sed -n 's/.*ERROR=\([0-9]*\).*/\1/p' "$_log" | tail -n 1)" \
    $_tables
  _OK_DOMAINS="${_OK_DOMAINS} ${_d}"
done

if [ -n "$_FAILED_DOMAINS" ]; then
  echo "MATERIALIZE_FAILED:dbt_build（域${_FAILED_DOMAINS} 的 dbt 非零退出；已成功域${_OK_DOMAINS:-（无）} 照常落账；retry 由 openship job 配置承担）" >&2
  exit 1
fi
# 只有 noop 时给专属码；同时有 dbt_build 时上面已以更严重的码退出（noop 域已在逐域告警点名）。
if [ -n "$_NOOP_DOMAINS" ]; then
  echo "MATERIALIZE_FAILED:noop（域${_NOOP_DOMAINS} 的 dbt 空跑：选择器没有匹配到可建节点，或输出缺 PASS= 汇总行；不落账）" >&2
  exit 1
fi
echo "MATERIALIZE_OK"
