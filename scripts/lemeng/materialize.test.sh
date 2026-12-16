#!/bin/sh
# materialize.test.sh — materialize.sh 的**判别面**测试（CI 接线见 .github/workflows/ci.yml，#679）。
# 为什么进 CI：这个脚本的承重判据全是「静默错」形态——
#   ① 名单回来：--select 悄悄长回命令里 ⇒ #677 假绿（解析数涨、执行集不变、run 照绿）结构性复发；
#   ② 值落 argv：env 从「-e VAR 透传」退化成「-e VAR=value」⇒ 密码进 ps，静默、只在被 ps 的那一刻泄漏；
#   ③ 守卫拆掉：缺值 fail-fast 变成跑到 dbt 连库才炸，晚失败难定位。
# 纯 sh（从脚本里抽真函数测，不复制实现）：不连库、不取网络、不起容器，秒级。
set -u

SRC=$(dirname "$0")/materialize.sh
[ -f "$SRC" ] || { echo "FATAL: 找不到 $SRC" >&2; exit 2; }

PASS=0; FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }
check() { # check <描述> <条件命令…>
  d=$1; shift
  if "$@"; then ok "$d"; else bad "$d"; fi
}

# 从被测脚本抽真函数（抽不到 = 判红，不跳过）
extract() {
  awk -v name="$1" '$0 ~ "^"name"\\(\\) \\{" {f=1} f {print} f && /^}$/ {exit}' "$SRC"
}

# ── ① mat_dbt_args：固定前缀；选择器**按域派生**且不在本函数里（#679 核心不变式）──────
DBT_ARGS=$(extract mat_dbt_args)
[ -n "$DBT_ARGS" ] || bad "mat_dbt_args 抽取失败（函数不存在或格式变了）"
DBT_BODY=$(echo "$DBT_ARGS" | sed '1d;/^}/d')  # 剥掉函数定义行与闭括号行
FIRST_WORD=$(echo "$DBT_BODY" | sed "s/printf '%s ' //" | awk 'NR==1{print $1}')  # 函数体是 printf 包装，剥掉取载荷首词
check "dbt 命令首词是 build（全量 seed+model+test）" sh -c '[ "$1" = build ]' _ "$FIRST_WORD"
PD=$(extract mat_profiles_dir 2>/dev/null || true)
check "mat_profiles_dir 读 PROFILES_DIR（宿主 \$R/dbt / 容器 /tmp/dbt-profiles）" sh -c 'echo "$1" | grep -F "PROFILES_DIR" >/dev/null' _ "${PD:-}"
check "带 --profiles-dir（经 mat_profiles_dir 适配）" sh -c 'echo "$1" | grep -F -- "--profiles-dir" >/dev/null' _ "$DBT_ARGS"
# 适配点：宿主模式 /usr/app；容器模式 $R/dbt（Wave 8，dbt 由平台 scheduler 在容器内执行）
check "不含 --select（名单回来 = #677 假绿复发）" sh -c '! echo "$1" | grep -q -- "--select"' _ "$DBT_ARGS"
check "不含任何 stg_/fct_ 模型名（按需名单的另一种长法）" sh -c '! echo "$1" | grep -Eq "stg_|fct_"' _ "$DBT_ARGS"

# ── ② mat_env_args：9 键、只透传键名、值不落 argv ─────────────────────────────
ENV_ARGS=$(extract mat_env_args)
[ -n "$ENV_ARGS" ] || bad "mat_env_args 抽取失败（函数不存在或格式变了）"
E_TOKENS=$(echo "$ENV_ARGS" | tr -s ' ' '\n' | sed '/^$/d' | grep -c '^-e$')
check "-e token 恰 12 个（键集由本函数唯一定义：9 基础 + 2 窗口键 #1614 + 1 闭窗键）" sh -c '[ "$1" = 12 ]' _ "$E_TOKENS"
E_EQ=$(echo "$ENV_ARGS" | tr -s ' ' '\n' | sed '/^$/d' | grep -c '=' || true)
check "带 = 的 token 恰 1 个（仅 DBT_HOST=pg_duckdb；值进 argv 就进 ps）" sh -c '[ "$1" = 1 ]' _ "$E_EQ"
check "带 = 的那个正是 DBT_HOST=pg_duckdb" sh -c 'echo "$1" | grep -qx "DBT_HOST=pg_duckdb"' _ "$(echo "$ENV_ARGS" | tr -s ' ' '\n' | grep '=')"
for k in DBT_USER DBT_PASSWORD DBT_DBNAME LEMENG_ZOS_BUCKET LEMENG_ZOS_REGION LEMENG_ZOS_ENDPOINT LEMENG_SUBJECT_ORG DATA_PLANE_DOMAINS AUDIT_WINDOW_START AUDIT_WINDOW_PATTERNS MAT_CLOSED_BEFORE; do
  check "透传键在场：-e ${k}" sh -c 'echo "$1" | grep -F -- "-e $2" >/dev/null' _ "$ENV_ARGS" "$k"
done

# ── ③ mat_require：缺值响亮失败、有值静默放行 ────────────────────────────────
eval "$(extract mat_require)"
REQ_OUT=$(mat_require 'POSTGRES_PASSWORD(pg_duckdb)' '' 2>&1); REQ_RC=$?
check "空值 ⇒ 退出码 1" sh -c '[ "$1" = 1 ]' _ "$REQ_RC"
check "空值 ⇒ 输出含 MATERIALIZE_FAILED:missing_env 契约字面量" sh -c 'echo "$1" | grep -q "MATERIALIZE_FAILED:missing_env"' _ "$REQ_OUT"
check "空值 ⇒ 报错点名缺的是哪个键" sh -c 'echo "$1" | grep -q "POSTGRES_PASSWORD"' _ "$REQ_OUT"
REQ_OK_OUT=$(mat_require 'POSTGRES_PASSWORD(pg_duckdb)' 'some-value' 2>&1); REQ_OK_RC=$?
check "非空值 ⇒ 退出码 0" sh -c '[ "$1" = 0 ]' _ "$REQ_OK_RC"
check "非空值 ⇒ 无输出" sh -c '[ -z "$1" ]' _ "$REQ_OK_OUT"

# ── ③-b mat_log_has_build：#1537 的判据（dbt 退出 0 ≠ 建了东西）─────────────────
# 选择器空匹配时 dbt 打印 `Nothing to do.` 并退出 0；旧脚本照打 MATERIALIZE_OK。
# 新判据：必须有 `PASS=<n>` 汇总行，且不含 `Nothing to do`。
LHB_FN=$(extract mat_log_has_build)
[ -n "$LHB_FN" ] || bad "mat_log_has_build 抽取失败（函数不存在或格式变了）"
eval "$LHB_FN"
_lhb=$(mktemp -d)
printf 'Done. PASS=26 WARN=0 ERROR=0 SKIP=0 TOTAL=26\n' > "$_lhb/ok"
printf 'Nothing to do. Try checking your model configs and model specification args\n' > "$_lhb/noop"
printf 'Completed successfully\n' > "$_lhb/nosum"
printf 'Nothing to do.\nDone. PASS=1 WARN=0 ERROR=0 SKIP=0 TOTAL=1\n' > "$_lhb/both"
mat_log_has_build "$_lhb/ok";      _rc_ok=$?
mat_log_has_build "$_lhb/noop";    _rc_noop=$?
mat_log_has_build "$_lhb/nosum";   _rc_nosum=$?
mat_log_has_build "$_lhb/both";    _rc_both=$?
mat_log_has_build "$_lhb/missing"; _rc_missing=$?
check "有 PASS= 汇总行 ⇒ 判为真跑过（rc 0）" sh -c '[ "$1" = 0 ]' _ "$_rc_ok"
check "Nothing to do ⇒ 判空跑（rc 1）" sh -c '[ "$1" = 1 ]' _ "$_rc_noop"
check "无 PASS= 汇总行 ⇒ 判空跑（rc 1，不再默认成功）" sh -c '[ "$1" = 1 ]' _ "$_rc_nosum"
check "Nothing to do 优先于偶然的 PASS= 行（rc 1）" sh -c '[ "$1" = 1 ]' _ "$_rc_both"
check "日志文件不存在 ⇒ rc 1（fail-closed）" sh -c '[ "$1" = 1 ]' _ "$_rc_missing"
rm -rf "$_lhb"

# ── ③-c mat_built_table_models：tables 档的落账对象是**真建成的 table 模型** ─────────
# 2026-11-09 实测：tables 档建了 16 个 table 模型，load_log 却按 `models/<域>/staging/*.sql`
# 的文件名落账 ⇒ 只写 `stg_*` 行，「16 个 table 模型的新鲜度」在 load_log 里永远查不到。
BTM_FN=$(extract mat_built_table_models)
[ -n "$BTM_FN" ] || bad "mat_built_table_models 抽取失败（函数不存在或格式变了）"
eval "$BTM_FN"
_btm=$(mktemp -d)
# 真机行形（含 ANSI 色码）+ 干扰项：增量模型、视图模型、数据测试都不该被当成 table 模型
printf '\033[0m16:56:33  1 of 108 OK created sql table model staging.fct_transfer_line_quality .......... [\033[32mSELECT 98351\033[0m in 129.51s]\n' > "$_btm/log"
printf '\033[0m16:58:38  2 of 108 OK created sql table model staging.fct_transfer_zero_cost_item ....... [\033[32mSELECT 709\033[0m in 124.92s]\n' >> "$_btm/log"
printf '\033[0m17:00:00  3 of 108 OK created sql table model staging.fct_transfer_line_quality ......... [\033[32mSELECT 98351\033[0m in 120.00s]\n' >> "$_btm/log"
printf '\033[0m17:01:00  4 of 108 OK created sql incremental model staging.fct_retail_sale ............. [\033[32mSELECT 10\033[0m in 1.00s]\n' >> "$_btm/log"
printf '\033[0m17:02:00  5 of 108 OK created sql view model staging.stg_lemeng_a .......................... [\033[32mOK\033[0m in 0.10s]\n' >> "$_btm/log"
printf '\033[0m17:11:37  Done. PASS=108 WARN=0 ERROR=0 SKIP=0 TOTAL=108\n' >> "$_btm/log"
BTM_OUT=$(mat_built_table_models "$_btm/log")
check "抽到两个 table 模型名（去 staging. 前缀）" \
  sh -c '[ "$(printf "%s" "$1" | tr "\n" " ")" = "fct_transfer_line_quality fct_transfer_zero_cost_item" ]' _ "$BTM_OUT"
check "增量模型 / 视图模型 / 汇总行**不算** table 模型" \
  sh -c '! printf "%s" "$1" | grep -Eq "fct_retail_sale|stg_lemeng_a|PASS="' _ "$BTM_OUT"
check "同名重复行只留一行（sort -u）" sh -c '[ "$(printf "%s\n" "$1" | grep -c .)" = 2 ]' _ "$BTM_OUT"
printf 'Nothing to do.\n' > "$_btm/empty"
BTM_EMPTY=$(mat_built_table_models "$_btm/empty")
check "日志里没有建成的 table 模型 ⇒ 空输出（调用方据此告警，不凭空造名字）" \
  sh -c '[ -z "$1" ]' _ "$BTM_EMPTY"
rm -rf "$_btm"

# ── ④ 静态接线：主流程真的用这两个函数（防「函数测绿但 docker run 没走它」）────
SRC_CONTENT=$(cat "$SRC")
if printf '%s\n' "$SRC_CONTENT" | grep -Fq -- '$(mat_env_args)'; then ok "docker run 行引用 \$(mat_env_args)（字面量在场）"; else bad "docker run 行引用 \$(mat_env_args)（字面量在场）"; fi
if printf '%s\n' "$SRC_CONTENT" | grep -Fq -- '$(mat_dbt_args)'; then ok "docker run 行引用 \$(mat_dbt_args)（字面量在场）"; else bad "docker run 行引用 \$(mat_dbt_args)（字面量在场）"; fi
if printf '%s\n' "$SRC_CONTENT" | grep -Fq -- '--select "$(mat_dbt_select "$_d")"'; then ok "docker run 行把选择器作为**带引号的单个实参**传下去（词分割会切坏它）"; else bad "docker run 行把选择器作为**带引号的单个实参**传下去（词分割会切坏它）"; fi

# ── ④-b 选择器是**派生三段式**（2026-10-18 补漏：+enabled 管不到 dbt/tests/）────────
SEL_FN=$(extract mat_dbt_select)
[ -n "$SEL_FN" ] || bad "mat_dbt_select 抽取失败（函数不存在或格式变了）"
eval "$SEL_FN"
SEL_OUT=$(mat_dbt_select forms)
check "选择器只含**派生**三段：path:models/<域> + config.materialized:seed + path:tests/<域>" \
  sh -c '[ "$1" = "path:models/$2 config.materialized:seed path:tests/$2" ]' _ "$SEL_OUT" forms
check "选择器里没有任何具体模型名（手抄名单的形态：stg_/fct_）" \
  sh -c '! echo "$1" | grep -Eq "stg_|fct_"' _ "$SEL_OUT"

# ── ④-c 车道事实源解析（A1）：registry 只传车道名，模型清单从 data-lanes.json 解析 ─────────
LANE_FN=$(extract mat_lane_select)
[ -n "$LANE_FN" ] || bad "mat_lane_select 抽取失败（函数不存在或格式变了）"
eval "$LANE_FN"
R="$(cd "$(dirname "$0")/../.." && pwd)"
LANE_10M=$(mat_lane_select retail_10m 2>/dev/null || true)
check "车道 retail_10m → fct_retail_sale" sh -c '[ "$1" = "fct_retail_sale" ]' _ "$LANE_10M"
LANE_PUR=$(mat_lane_select nonretail_1h.purchase 2>/dev/null || true)
check "车道 nonretail_1h.purchase → fct_purchase（concentration 已改表、移出车道）" \
  sh -c '[ "$1" = "fct_purchase" ]' _ "$LANE_PUR"
LANE_DAILY=$(mat_lane_select daily_report 2>/dev/null || true)
check "车道 daily_report → 两个日粒度 mart" \
  sh -c '[ "$1" = "fct_retail_item_profit fct_retail_profit" ]' _ "$LANE_DAILY"
if mat_lane_select nope >/dev/null 2>&1; then
  bad "未知车道应非零退出（fail loud，不静默空选）"
else
  ok "未知车道 ⇒ 非零退出（fail loud）"
fi
# ── ④-d 月度对账窗口（#3038）：start = 月初；glob 与 start 同月 ─────────────
AMF=$(extract audit_month_pair)
[ -n "$AMF" ] || bad "audit_month_pair 抽取失败（函数不存在或格式变了）"
eval "$AMF"
MP=$(audit_month_pair)
MP_START=${MP%% *}; MP_GLOB=${MP#* }
MP_VERDICT=$(python3 - "$MP_START" "$MP_GLOB" <<'PYM'
import datetime, sys
start, glob = sys.argv[1], sys.argv[2]
try:
    d = datetime.date.fromisoformat(start)
except ValueError:
    print('bad'); raise SystemExit
print('ok' if d.day == 1 and glob == d.strftime('%Y-%m') + '-*' else 'bad')
PYM
)
check "月度窗口：start 是月初且 glob 与 start 同月（${MP_START} / ${MP_GLOB}）" \
  sh -c '[ "$1" = ok ]' _ "$MP_VERDICT"
check "audit 档引用 MATERIALIZE_AUDIT_MONTH（静态接线）" \
  sh -c 'printf "%s" "$1" | grep -Fq "MATERIALIZE_AUDIT_MONTH"' _ "$SRC_CONTENT"
check "tick 档引用 MATERIALIZE_LANE（静态接线）" \
  sh -c 'printf "%s" "$1" | grep -Fq "MATERIALIZE_LANE"' _ "$SRC_CONTENT"
check "hourly 档引用 MATERIALIZE_LANE / MATERIALIZE_HOURLY_SELECT（静态接线）" \
  sh -c 'printf "%s" "$1" | grep -Fq "MATERIALIZE_HOURLY_SELECT"' _ "$SRC_CONTENT"
# 分块（B2）：车道分支内必须允许子集覆盖——并且**仍然走车道分支**（排除集在那边）。
# 判据不是「文件里出现过这两个词」（那在 SELECT-only 分支也有），而是「车道分支块里出现了子集」。
LANE_BLOCK=$(awk '/if \[ -n "\$\{MATERIALIZE_LANE:-\}" \]; then/{f=1} f{print} f && /^  elif \[ -n "\$\{MATERIALIZE_HOURLY_SELECT:-\}" \]; then/{exit}' "$SRC")
# 判据必须落在**赋值行**上：注释里提到这个名字不算（否则删掉赋值仍绿——本轮变异实测）。
SUB_LINE='_select="$MATERIALIZE_HOURLY_SELECT"'
check "分块：车道分支内确有子集赋值（B2）" \
  sh -c 'printf "%s" "$1" | grep -Fq "$2"' _ "$LANE_BLOCK" "$SUB_LINE"
check "分块：覆盖发生在「已解析车道选择器」之后（否则等于没声明车道）" \
  sh -c 'printf "%s" "$1" | awk -v s="$2" "index(\$0, \"mat_lane_select\"){a=NR} index(\$0, s){b=NR} END{exit !(b>a)}"' _ "$LANE_BLOCK" "$SUB_LINE"
check "hourly 落账按本轮模型反推 staging（静态接线）" \
  sh -c 'printf "%s" "$1" | grep -Fq "mat_staging_watermarks" ' _ "$SRC_CONTENT"

# ── ④-d 本轮模型 → 上游 staging（A3 按车道落账的基础）────────────────────────────
BM_FN=$(extract mat_built_models)
[ -n "$BM_FN" ] || bad "mat_built_models 抽取失败"
eval "$BM_FN"
BM_DIR=$(mktemp -d)
printf '\033[0m1 of 3 OK created sql incremental model staging.fct_a .......... [SELECT 1 in 0.1s]\n' > "$BM_DIR/log"
printf '\033[0m2 of 3 OK created sql table model staging.fct_b ................ [SELECT 1 in 0.1s]\n' >> "$BM_DIR/log"
printf '\033[0m3 of 3 OK created sql view model staging.stg_c ............... [OK in 0.1s]\n' >> "$BM_DIR/log"
BM_OUT=$(mat_built_models "$BM_DIR/log" | tr '\n' ' ')
check "mat_built_models 抽 table/incremental/view 三类（space-separated）" \
  sh -c '[ "$1" = "fct_a fct_b stg_c " ]' _ "$BM_OUT"
SW_FN=$(extract mat_staging_watermarks)
[ -n "$SW_FN" ] || bad "mat_staging_watermarks 抽取失败"
eval "$SW_FN"
cat > "$BM_DIR/manifest.json" <<'JSON'
{"nodes":{
 "model.lemeng.fct_a":{"name":"fct_a","resource_type":"model","depends_on":{"nodes":["model.lemeng.stg_a"]}},
 "model.lemeng.stg_a":{"name":"stg_a","resource_type":"model","depends_on":{"nodes":[]}},
 "model.lemeng.stg_b":{"name":"stg_b","resource_type":"model","depends_on":{"nodes":[]}}
}}
JSON
SW_OUT=$(mat_staging_watermarks "$BM_DIR/manifest.json" fct_a)
check "上游 staging 反推（fct_a → stg_a）" sh -c '[ "$1" = "stg_a" ]' _ "$SW_OUT"
SW_SELF=$(mat_staging_watermarks "$BM_DIR/manifest.json" stg_b)
check "自身是 stg_* 也纳入（stg_b → stg_b）" sh -c '[ "$1" = "stg_b" ]' _ "$SW_SELF"
rm -rf "$BM_DIR"

# ── ⑤ 物化落账（spec §10.1 + §10.7.2）：load_log DDL 与水位 SQL 的判别面 ──────────
LOG_SQL_FN=$(extract mat_load_log_sql)
[ -n "$LOG_SQL_FN" ] || bad "mat_load_log_sql 抽取失败（函数不存在或格式变了）"
eval "$LOG_SQL_FN"
LOG_SQL=$(mat_load_log_sql)
check "load_log SQL 幂等建表（CREATE TABLE IF NOT EXISTS，列形照 spec §10.1）" \
  sh -c 'echo "$1" | grep -Fq "CREATE TABLE IF NOT EXISTS data.load_log(materialized_at timestamptz default now(), tests_pass int, tests_error int, status text);"' _ "$LOG_SQL"
check "load_log SQL 幂等补水位列 relation（spec §10.7.2；旧表加列，新表 CREATE 后跟上）" \
  sh -c 'echo "$1" | grep -Fq "ALTER TABLE data.load_log ADD COLUMN IF NOT EXISTS relation text;"' _ "$LOG_SQL"
check "load_log SQL 幂等补水位列 max_bizday（spec §10.7.2）" \
  sh -c 'echo "$1" | grep -Fq "ALTER TABLE data.load_log ADD COLUMN IF NOT EXISTS max_bizday date;"' _ "$LOG_SQL"

# ── ⑤-b 逐表水位（spec §10.7.2）：INSERT 形状判别面 ─────────────────────────────
WM_FN=$(extract mat_watermark_sql)
[ -n "$WM_FN" ] || bad "mat_watermark_sql 抽取失败（函数不存在或格式变了）"
eval "$WM_FN"
WM_SQL=$(mat_watermark_sql 26 0 'stg_lemeng_a=2026-11-06' 'stg_lemeng_b=2026-11-07')
check "水位 SQL 事务包裹（BEGIN..COMMIT ⇒ now() 是事务起点，同次物化各行同一 materialized_at）" \
  sh -c 'echo "$1" | head -n 1 | grep -qx "BEGIN;" && echo "$1" | tail -n 1 | grep -qx "COMMIT;"' _ "$WM_SQL"
# ⚠️ 形状是 `VALUES (字面量)` 而**不是** `SELECT max(bizday) FROM staging.x`（issue #1624）：
# staging 是湖视图，pg_duckdb 的 `INSERT … SELECT … FROM 湖视图` 会报
# `DuckDB does not support modififying Postgres tables`（2026-11-07 真机三分对照）。
INS_SHAPE="INSERT INTO data.load_log (relation, max_bizday, materialized_at, tests_pass, tests_error, status) VALUES ('stg_lemeng_a', date '2026-11-06', now(), 26, 0, 'ok');"
check "逐表 INSERT 形状逐字（relation 非空点名到表、**字面量**日期、PASS/ERROR 落位）" \
  sh -c 'echo "$1" | grep -Fq "$2"' _ "$WM_SQL" "$INS_SHAPE"
check "多表逐表一行（第二张表也在场，各自带自己的日期）" \
  sh -c 'echo "$1" | grep -Fq "VALUES ('"'"'stg_lemeng_b'"'"', date '"'"'2026-11-07'"'"', now(), 26, 0, '"'"'ok'"'"');"' _ "$WM_SQL"
check "不得再出现 INSERT…SELECT…FROM staging（湖视图作 INSERT 源会报 DuckDB 写 PG 表）" \
  sh -c '! echo "$1" | grep -Fq "FROM staging."' _ "$WM_SQL"
WM_NULL=$(mat_watermark_sql '' '' 'stg_lemeng_a=2026-11-06')
check "解析不到 PASS/ERROR ⇒ 插 NULL（落账不因解析失败缺账/失败）" \
  sh -c 'echo "$1" | grep -Fq ", now(), NULL, NULL, '"'"'ok'"'"');"' _ "$WM_NULL"
WM_JUNK=$(mat_watermark_sql '2x' '-1' 'stg_lemeng_a=2026-11-06')
check "非数字 PASS/ERROR ⇒ 同样 NULL（fail-soft，不把垃圾拼进 SQL）" \
  sh -c 'echo "$1" | grep -Fq ", now(), NULL, NULL, '"'"'ok'"'"');"' _ "$WM_JUNK"
WM_NODATE=$(mat_watermark_sql 26 0 'stg_lemeng_a=')
check "取不到 max_bizday ⇒ 该行 max_bizday 落 NULL（水位未知 ≠ 捏造）" \
  sh -c 'echo "$1" | grep -Fq "VALUES ('"'"'stg_lemeng_a'"'"', NULL, now(), 26, 0, '"'"'ok'"'"');"' _ "$WM_NODATE"
WM_BADDATE=$(mat_watermark_sql 26 0 "stg_lemeng_a=2026-11-06'); drop table x; --")
check "日期形状异常（注入）⇒ 落 NULL，不拼进 SQL" \
  sh -c '! echo "$1" | grep -Fq "drop table"' _ "$WM_BADDATE"

# ── ⑤-c 表名形状判定跨 locale 确定（CI fix round 1）──────────────────────────────
# 现象：`case "$_wt" in *[!a-z0-9_]*)` 的括号区间按**运行时 collation** 解释——glibc 的
# UTF-8 locale 里 a-z 的排序跨度罩住大写字母（A 排在 a 与 b 之间），与 macOS 的 ASCII
# 语义相反 ⇒ 同一个名字两平台判定相反（stg_OK1 本地判「安全」、CI 判「异常」⇒ INSERT
# 缺失、断言红）。实现钉 LC_ALL=C 后，这里钉「**两个 locale 同一个答案**」。
# 语义同时钉死：标识符只认小写蛇形——PG 未加引号的标识符折叠成小写，`staging.stg_OK1`
# 本来就指不到那张表 ⇒ 「含大写 = 异常跳过」是正确语义，不是误伤。
WM_LOC_OK='stg_ok1'                    # 安全形状（全小写）⇒ 必须拼进 INSERT
WM_LOC_BAD1='stg_OK1'                  # 含大写 ⇒ 异常（折叠后指不到表）
WM_LOC_BAD2='stg_x; drop table y'      # 注入形状 ⇒ 异常
wm_check_at() { # wm_check_at <locale 标签>：当前 locale 环境下调**真函数**断言三态
  _wm_sql=$(mat_watermark_sql 26 0 "$WM_LOC_OK=2026-11-07" "$WM_LOC_BAD1=2026-11-07" "$WM_LOC_BAD2=2026-11-07" 2>/dev/null)
  _wm_err=$( (mat_watermark_sql 26 0 "$WM_LOC_OK=2026-11-07" "$WM_LOC_BAD1=2026-11-07" "$WM_LOC_BAD2=2026-11-07") 2>&1 >/dev/null)
  check "表名形状判定@$1：安全名 stg_ok1 拼 INSERT" \
    sh -c 'echo "$1" | grep -Fq "VALUES ('"'"'stg_ok1'"'"', date '"'"'2026-11-07'"'"'"' _ "$_wm_sql"
  check "表名形状判定@$1：大写名 stg_OK1 判异常跳过（不拼进 SQL）" \
    sh -c '! echo "$1" | grep -Fq "stg_OK1"' _ "$_wm_sql"
  check "表名形状判定@$1：注入形状不拼进 SQL" \
    sh -c '! echo "$1" | grep -Fq "drop table"' _ "$_wm_sql"
  check "表名形状判定@$1：两个异常名都有告警点名（fail-soft 可见）" \
    sh -c '[ "$(echo "$1" | grep -c "异常表名")" = 2 ]' _ "$_wm_err"
}
WM_SAVED_LC=${LC_ALL-}; WM_SAVED_LANG=${LANG-}
# a) LC_ALL=C 下必过（形状判定的锚定 locale）
LC_ALL=C; LANG=C; export LC_ALL LANG
wm_check_at 'LC_ALL=C'
# b) runner 有 en_US.UTF-8 ⇒ 同断言重跑（没有则跳过——钉的是「两 locale 同答案」；
#    CI 的 glibc 常有它，本机 macOS 也常驻，故这条在两平台通常都真跑）
if locale -a 2>/dev/null | grep -qiE 'en_US\.utf-?8'; then
  LC_ALL=en_US.UTF-8; LANG=en_US.UTF-8; export LC_ALL LANG
  wm_check_at 'en_US.UTF-8'
else
  ok "本机 locale -a 无 en_US.UTF-8 ⇒ 跨 locale 重跑跳过（CI/Linux 常有，钉子不空转）"
fi
LC_ALL=$WM_SAVED_LC; LANG=$WM_SAVED_LANG; export LC_ALL LANG

# ── ⑥ 全流程（假 docker，手法照 sync-data-plane.test.sh）：成功写账 / 失败不写 ──
STUB_E2E=$(mktemp -d)
mkdir -p "$STUB_E2E/bin"
cat > "$STUB_E2E/bin/docker" <<'STUB'
#!/bin/sh
# 假 docker：只认 materialize.sh 用到的三个子命令；全部调用原样记进 $STUB_STATE/calls.log
# （形状断言的取证面）。env 夹具按容器名放 $STUB_ENV_DIR/env.<名>。
mkdir -p "$STUB_STATE"
printf '%s\n' "docker $*" >> "$STUB_STATE/calls.log"
if [ "$1" = inspect ]; then
  cat "$STUB_ENV_DIR/env.$2" 2>/dev/null
elif [ "$1" = exec ]; then
  # $4 = 容器名（docker exec -e K=V <容器> psql …）。按容器分角色回话：
  #   plat → 主体 org 查询的应答；pg → 水位表清单查询的应答（spec §10.7.2 的
  #   information_schema 点名——两条 psql 调用在 calls.log 里各留原样取证）。
  if [ "$4" = plat ]; then
    echo stub-org
  elif [ "$4" = pg ]; then
    # 同一个 pg 容器上有**两种**查询，必须分开回答（2026-11-07 #1624 起）：
    #   ① 水位表清单（information_schema 点名）→ 回全 staging 清单（含别的域，域裁剪由脚本做）
    #   ② 取各关系 max(bizday)（纯 SELECT，`coalesce(max(bizday)::text`）→ 回「名=日期」
    case "$*" in
      *"coalesce(max(bizday)::text"*)
        printf '2026-11-06\n' ;;
      *)
        # 真机形态：information_schema 里既有源 staging 视图，也有落 schema staging 的 table 模型
        printf 'stg_lemeng_a\nstg_lemeng_b\nstg_forms_submission\nfct_lemeng_x\nfct_lemeng_y\n' ;;
    esac
  fi
  [ "${STUB_EXEC_FAIL:-0}" = 1 ] && exit 1
elif [ "$1" = run ]; then
  # dbt 收尾会写 run_results.json（节点级重试的唯一输入，#1621/#3229）⇒ 桩照写，`args.select`
  # 取它**真实收到的** --select（真机形状：字符串列表、原样）。四个旋钮（都默认关）：
  #   STUB_DBT_FAIL_ONCE=1      本用例的**第一次** run 失败：失败节点 = $STUB_DBT_FAILED_NODES（空格分隔）
  #   STUB_DBT_KEEP_RESULTS=1   不写（用例预先放好了别人的 run_results.json，模拟并发 job 覆盖）
  #   STUB_DBT_RESULTS_NO_ARGS=1 写出的 run_results 不带 args（形状判不了的旧/异形文件）
  # 按域失败（拆爆炸半径的用例）：脚本逐域跑时用「逐命令 env 赋值」把单个域给 docker CLI
  # ⇒ 本桩读得到 ${DATA_PLANE_DOMAINS}（**不是**从 argv —— 域值刻意只走 env、不进 ps）。
  # ⚠️ 按**域集合**匹配（逗号拆开逐项），不是整串子串：这样「一次全量跑 lemeng,forms」
  # 也会因 forms 而红 ⇒ 下面「绿域照常落账」那条在**改动前**会红（用例真有判别力）。
  _sel=''; _prev=''
  for _a in "$@"; do
    [ "$_prev" = --select ] && _sel=$_a
    _prev=$_a
  done
  _fail_nodes=''
  if [ "${STUB_DBT_FAIL_ONCE:-0}" = 1 ] && [ ! -f "$STUB_STATE/failed_once" ]; then
    : > "$STUB_STATE/failed_once"
    _fail_nodes="${STUB_DBT_FAILED_NODES:-assert_lemeng__x}"
  fi
  if [ "${STUB_DBT_KEEP_RESULTS:-0}" != 1 ] && [ -n "${STUB_TARGET_DIR:-}" ]; then
    _res=''
    for _n in $_fail_nodes; do
      _res="$_res{\"unique_id\":\"test.$_n\",\"status\":\"fail\"},"
    done
    # args.select 的真机形状：dbt 把一个 `--select "a b"` **按空白拆成多个元素**（2026-12-16 实测
    # /app/dbt-target/run_results.json：['fct_hq_outbound', 'fct_outbound_region']）⇒ 桩照拆。
    _jsel=''
    for _t in $_sel; do _jsel="$_jsel\"$_t\","; done
    _args=''
    [ "${STUB_DBT_RESULTS_NO_ARGS:-0}" = 1 ] || _args="\"args\":{\"select\":[${_jsel%,}],\"which\":\"build\"},"
    printf '{%s"results":[%s{"unique_id":"model.staging.fct_lemeng_x","status":"success"}]}' "$_args" "$_res" \
      > "$STUB_TARGET_DIR/run_results.json"
  fi
  if [ -n "${STUB_DBT_FAIL_DOMAINS:-}" ]; then
    case " $(printf '%s' "${DATA_PLANE_DOMAINS:-}" | tr ',' ' ') " in
      *" ${STUB_DBT_FAIL_DOMAINS} "*)
        printf 'Completed with errors\nDone. PASS=20 WARN=0 ERROR=6 SKIP=0 TOTAL=26\n'; exit 1;;
    esac
  fi
  if [ "${STUB_DBT_FAIL:-0}" = 1 ]; then
    printf 'Completed with errors\nDone. PASS=20 WARN=0 ERROR=6 SKIP=0 TOTAL=26\n'
    exit 1
  fi
  if [ "${STUB_DBT_NOOP:-0}" = 1 ]; then
    # 选择器空匹配的真机形态（2026-11-07 实测）：只有这一行、退出 0。
    printf 'Nothing to do. Try checking your model configs and model specification args\n'
    exit 0
  fi
  if [ "${STUB_DBT_NO_SUMMARY:-0}" = 1 ]; then
    printf 'Completed successfully\n'
    exit 0
  fi
  if [ "${STUB_DBT_PASS0:-0}" = 1 ]; then
    # 汇总行存在但 PASS=0（dbt 退出 0）：audit 档空转的第三种形态（#3246）。
    printf 'Completed successfully\nDone. PASS=0 WARN=0 ERROR=0 SKIP=0 TOTAL=0\n'
    exit 0
  fi
  if [ -n "$_fail_nodes" ]; then
    printf 'Completed with 1 error, 0 partial successes, and 0 warnings:\nFailure in test %s\n' "$_fail_nodes"
    printf 'Done. PASS=20 WARN=0 ERROR=1 SKIP=0 TOTAL=21\n'
    exit 1
  fi
  # tables 档的建模型行（真机行形）：落账对象靠解析这些行得到，不是猜文件名。
  case "$*" in
    *"config.materialized:table"*)
      printf '\033[0m1 of 2 OK created sql table model staging.fct_lemeng_x .......... [\033[32mSELECT 10\033[0m in 1.00s]\n'
      printf '\033[0m2 of 2 OK created sql table model staging.fct_lemeng_y .......... [\033[32mSELECT 5\033[0m in 0.50s]\n'
      ;;
  esac
  printf 'Completed successfully\nDone. PASS=26 WARN=0 ERROR=0 SKIP=0 TOTAL=26\n'
fi
exit 0
STUB
chmod 0755 "$STUB_E2E/bin/docker"
mkdir -p "$STUB_E2E/repo/dbt/models/lemeng/staging" "$STUB_E2E/repo/dbt/models/forms/staging"
: > "$STUB_E2E/repo/dbt/profiles.yml"   # profiles.yml 在场 ⇒ 不触发自愈分支（生产常态）
# 节点级重试的名单由真解析器给（不复制实现）：把真的 dbt-failed-nodes.py 放进桩检出；
# dbt-target 在宿主模式恒为 <repo>/dbt/target（materialize.sh 不认 MATERIALIZE_TARGET_DIR）⇒ 桩写
# run_results.json 的目录必须是同一个（生产是 executor 共享卷 /app/dbt-target，用例里就是这个桩目录）。
mkdir -p "$STUB_E2E/repo/scripts/lemeng" "$STUB_E2E/repo/dbt/target"
cp "$(dirname "$SRC")/dbt-failed-nodes.py" "$STUB_E2E/repo/scripts/lemeng/dbt-failed-nodes.py"
# 逐域落账的模型名从**树**派生（mat_domain_staging_models）⇒ 桩检出必须有真实的域目录，
# 否则本域的落账表集会空掉（这正是「树派生」与「手写名单」的差别所在）。
: > "$STUB_E2E/repo/dbt/models/lemeng/staging/stg_lemeng_a.sql"
: > "$STUB_E2E/repo/dbt/models/lemeng/staging/stg_lemeng_b.sql"
: > "$STUB_E2E/repo/dbt/models/forms/staging/stg_forms_submission.sql"
mkdir -p "$STUB_E2E/envdir"
printf 'POSTGRES_PASSWORD=stub-pw\nPOSTGRES_USER=stub-user\nPOSTGRES_DB=stub-db\n' > "$STUB_E2E/envdir/env.pg"
printf 'ZOS_BUCKET=b\nZOS_REGION=r\nZOS_ENDPOINT=http://e\n'                      > "$STUB_E2E/envdir/env.console"
printf 'POSTGRES_PASSWORD=pw2\nPOSTGRES_USER=user2\nPOSTGRES_DB=db2\n'           > "$STUB_E2E/envdir/env.plat"

run_mat() { # $1=用例名 → 假 docker 跑 materialize.sh，stdout/stderr 落 $STUB_E2E/<名>/，回显退出码
  _w="$STUB_E2E/$1"; mkdir -p "$_w"
  MATERIALIZE_REPO_DIR="$STUB_E2E/repo" \
  MATERIALIZE_PG_CT=pg MATERIALIZE_CONSOLE_CT=console MATERIALIZE_PLAT_CT=plat \
  MATERIALIZE_NETWORK=stub-net MATERIALIZE_DBT_IMAGE=stub-dbt:stub \
  MATERIALIZE_SCOPE="${SCOPE_FIXTURE:-full}" \
  MATERIALIZE_TICK_SELECT="${TICK_SELECT_FIXTURE:-fct_retail_sale}" \
  MATERIALIZE_HOURLY_SELECT="${HOURLY_SELECT_FIXTURE:-}" \
  DATA_PLANE_DOMAINS="${DOMAINS_FIXTURE-lemeng}" \
  STUB_STATE="$_w/state" STUB_ENV_DIR="$STUB_E2E/envdir" STUB_TARGET_DIR="$STUB_E2E/repo/dbt/target" \
  STUB_DBT_FAIL="${STUB_DBT_FAIL:-0}" STUB_DBT_NO_SUMMARY="${STUB_DBT_NO_SUMMARY:-0}" \
  STUB_DBT_NOOP="${STUB_DBT_NOOP:-0}" STUB_DBT_PASS0="${STUB_DBT_PASS0:-0}" \
  OO_BASE='' OO_ORG='' OO_AUTH='' OO_READ_URL='' OO_READ_ORG='' OO_READ_TOKEN='' \
  STUB_DBT_FAIL_DOMAINS="${STUB_DBT_FAIL_DOMAINS:-}" \
  STUB_DBT_FAIL_ONCE="${STUB_DBT_FAIL_ONCE:-0}" STUB_DBT_FAILED_NODES="${STUB_DBT_FAILED_NODES:-}" \
  STUB_DBT_KEEP_RESULTS="${STUB_DBT_KEEP_RESULTS:-0}" STUB_DBT_RESULTS_NO_ARGS="${STUB_DBT_RESULTS_NO_ARGS:-0}" \
  STUB_EXEC_FAIL="${STUB_EXEC_FAIL:-0}" \
  PATH="$STUB_E2E/bin:$PATH" \
  sh "$SRC" >"$_w/out" 2>"$_w/err"
  printf '%s' "$?"
}
LOG_GREP() { # LOG_GREP <用例名> <字面量>：该跑的 calls.log 里找得到该字面量吗（check 直接调本函数）
  # `--` 必须有：模式以 `-` 开头（如 `--select`）时 grep 会把它当选项。
  grep -Fq -- "$2" "$STUB_E2E/$1/state/calls.log" 2>/dev/null
}

# 成功路径：dbt 绿 ⇒ 退出 0、末行 MATERIALIZE_OK、向仓写逐表水位行（PASS/ERROR 从 dbt 输出解析）
st=$(run_mat ok)
check "落账：dbt 成功 ⇒ 退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
check "落账：dbt 成功 ⇒ 末行 MATERIALIZE_OK" sh -c 'tail -n 1 "$1" | grep -qx "MATERIALIZE_OK"' _ "$STUB_E2E/ok/out"
check "落账：向仓 exec psql 写 load_log（幂等建表在场）" LOG_GREP ok "CREATE TABLE IF NOT EXISTS data.load_log("
check "水位：先向仓查水位表清单（information_schema 点名 staging 内含 bizday 列的表，spec §10.7.2）" \
  LOG_GREP ok "SELECT table_name FROM information_schema.columns WHERE table_schema='staging' AND column_name='bizday'"
check "水位：清单里的每张表各一行（relation 非空点名到表，PASS/ERROR=26/0 来自 dbt 汇总行）" \
  LOG_GREP ok "VALUES ('stg_lemeng_a', "
check "水位：第二张表同样落位（逐表，不是一行汇总）" \
  LOG_GREP ok "VALUES ('stg_lemeng_b', "
check "水位：取最大值走**纯 SELECT**（湖视图不能作 INSERT…SELECT 的源，#1624）" \
  LOG_GREP ok "select coalesce(max(bizday)::text,'') from staging.stg_lemeng_a"
check "水位：取最大值带下界字面量（裸 max 会 LIST 全部分区，实测 >2 分钟不返回）" \
  LOG_GREP ok "where bizday >= date '"
check "水位：INSERT 用字面量 VALUES 形态（拼进 SQL 的句子不得再含 FROM staging.）" \
  sh -c '! grep -Fq "INSERT INTO data.load_log (relation, max_bizday, materialized_at, tests_pass, tests_error, status) SELECT" "$1"' _ "$STUB_E2E/ok/state/calls.log"
check "水位：旧「仓级」行（relation NULL）不再新写（VALUES 形态的仓级 INSERT 不在场）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/ok/state/calls.log" "INSERT INTO data.load_log (status, tests_pass, tests_error) VALUES"
check "水位：**别的域**的表不落账（域裁剪生效——本面只有 lemeng，forms 的表不在水位行里）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/ok/state/calls.log" "stg_forms_submission"

# tick 档正常：只跑具名模型，末行 MATERIALIZE_OK scope=tick，水位写该模型一行
SCOPE_FIXTURE=tick
st=$(run_mat tick_ok)
check "tick：正常 ⇒ 退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
check "tick：末行 MATERIALIZE_OK scope=tick" sh -c 'tail -n 1 "$1" | grep -qx "MATERIALIZE_OK scope=tick"' _ "$STUB_E2E/tick_ok/out"
check "tick：选择器作为单个实参传下去（--select fct_retail_sale）" LOG_GREP tick_ok "--select fct_retail_sale"
check "tick：水位只写 tick 模型一行" LOG_GREP tick_ok "VALUES ('fct_retail_sale', "
unset SCOPE_FIXTURE

# tables 档落账口径（2026-11-09）：落账对象是**本次真建成的 table 模型**，不是 staging 文件名。
# 改动前：`_tables` 由 `models/<域>/staging/*.sql` 的文件名派生 ⇒ load_log 只写 stg_*，
# 「16 个 table 模型的新鲜度」查不到（探活看不见自己的债）。
SCOPE_FIXTURE=tables
st=$(run_mat tables_ok)
check "tables：正常 ⇒ 退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
check "tables：末行 MATERIALIZE_OK scope=tables" sh -c 'tail -n 1 "$1" | grep -qx "MATERIALIZE_OK scope=tables"' _ "$STUB_E2E/tables_ok/out"
check "tables：load_log 落的是 **table 模型**名（fct_lemeng_x）" LOG_GREP tables_ok "VALUES ('fct_lemeng_x', "
check "tables：另一个 table 模型也落账（fct_lemeng_y）" LOG_GREP tables_ok "VALUES ('fct_lemeng_y', "
check "tables：**不再**拿 staging 文件名冒充（stg_lemeng_a 无水位行）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/tables_ok/state/calls.log" "VALUES ('stg_lemeng_a', "
# #2815：默认选择器必须显式含 staging（`config.materialized:table,path:...` 联合选择器不含它；
# 少了这一项，热层三腿的 view 永远不会被重建，生产一直读旧两腿版）。
check "tables：默认选择器含 staging 视图（#2815）" \
  sh -c 'printf "%s" "$1" | grep -Fq "path:models/\$TABLES_DOMAIN/staging"' _ "$SRC_CONTENT"
unset SCOPE_FIXTURE

# ★ #1537：tick 选择器空匹配 ⇒ dbt 退出 0 但 `Nothing to do.` ⇒ 必须判 noop，不许假绿
SCOPE_FIXTURE=tick
STUB_DBT_NOOP=1
st=$(run_mat tick_noop)
STUB_DBT_NOOP=0
unset SCOPE_FIXTURE
check "tick 空跑 ⇒ 退出码 1（dbt 退出 0 不再等于成功）" sh -c '[ "$1" = 1 ]' _ "$st"
check "tick 空跑 ⇒ MATERIALIZE_FAILED:noop 契约字面量" sh -c 'grep -q "MATERIALIZE_FAILED:noop" "$1"' _ "$STUB_E2E/tick_noop/err"
check "tick 空跑 ⇒ 不写任何水位（空跑不许让 data_as_of 假前进）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/tick_noop/state/calls.log" "INSERT INTO data.load_log"
check "tick 空跑 ⇒ 末行不是 MATERIALIZE_OK" \
  sh -c '! tail -n 1 "$1" | grep -qx "MATERIALIZE_OK scope=tick"' _ "$STUB_E2E/tick_noop/out"

# ── 节点级重试只认「本轮、且自己」的失败（#3229）──────────────────────────────────
# 背景：dbt-target 是 executor 的**共享卷**（deploy/data-compose.yml：dbt-artifacts:/app/dbt-target），
# 并发 job 同一秒收尾时 run_results.json 被别人覆盖。2026-12-14 真机：dbt_hourly_inventory 自身
# `Done. PASS=2 ERROR=0`，却重试了 dbt_hourly_retail_derived 的失败节点并判红（09:13 / 13:13 两次）。
RR="$STUB_E2E/repo/dbt/target/run_results.json"
SCOPE_FIXTURE=hourly
HOURLY_SELECT_FIXTURE=fct_inventory_snapshot
# A. 自己全绿 + 共享 run_results 里躺着**别人的**失败节点 ⇒ 收工（改动前：重试 3 轮后判失败）
printf '%s\n' '{"args":{"select":["fct_order_event"],"which":"build"},"results":[{"unique_id":"test.assert_fct_order_event_grain_unique","status":"fail"}]}' > "$RR"
STUB_DBT_KEEP_RESULTS=1
st=$(run_mat hourly_green_foreign)
STUB_DBT_KEEP_RESULTS=0
check "★ 重试名单：自身全绿 ⇒ 退出码 0（不读共享 run_results，不被别人的失败节点拖下水）" sh -c '[ "$1" = 0 ]' _ "$st"
check "重试名单：自身全绿 ⇒ 末行 MATERIALIZE_OK scope=hourly" \
  sh -c 'tail -n 1 "$1" | grep -qx "MATERIALIZE_OK scope=hourly"' _ "$STUB_E2E/hourly_green_foreign/out"
check "重试名单：自身全绿 ⇒ 没进重试轮" sh -c '! grep -q "hourly 重试" "$1"' _ "$STUB_E2E/hourly_green_foreign/out"
check "重试名单：自身全绿 ⇒ 没去跑别人的失败节点" \
  sh -c '! grep -Fq -- "--select assert_fct_order_event_grain_unique" "$1"' _ "$STUB_E2E/hourly_green_foreign/state/calls.log"
# B. 自己这轮真有失败节点 ⇒ 节点级重试照旧（只重跑失败的那一个，第二轮绿即收工）
rm -f "$RR"
STUB_DBT_FAIL_ONCE=1
STUB_DBT_FAILED_NODES=assert_lemeng__x
st=$(run_mat hourly_retry_own)
STUB_DBT_FAIL_ONCE=0
STUB_DBT_FAILED_NODES=''
check "重试名单：自己的失败节点 ⇒ 第二轮重试后退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
check "重试名单：自己的失败节点 ⇒ 只重跑该节点（--select assert_lemeng__x）" LOG_GREP hourly_retry_own "--select assert_lemeng__x"
check "重试名单：自己的失败节点 ⇒ 共两次 dbt（首轮 + 一轮重试）" \
  sh -c '[ "$(grep -c "run --rm" "$1")" = 2 ]' _ "$STUB_E2E/hourly_retry_own/state/calls.log"
# B2. 两个失败节点：重试轮的选择器是 "a b" 一个实参，dbt 记成 ["a","b"] ⇒ 归属判定必须**按词比**
#     （真机 /app/dbt-target/run_results.json 实测形状；整串比会把多节点车道恒判「别人的」）
rm -f "$RR"
STUB_DBT_FAIL_ONCE=1
STUB_DBT_FAILED_NODES='assert_lemeng__x assert_lemeng__y'
st=$(run_mat hourly_retry_two)
STUB_DBT_FAIL_ONCE=0
STUB_DBT_FAILED_NODES=''
check "★ 重试名单：两个失败节点（--select 记成两元素）⇒ 重试轮仍认得出是自己的，退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
check "重试名单：两个失败节点 ⇒ 一轮重试同时带上两个（--select \"a b\" 单实参）" LOG_GREP hourly_retry_two "--select assert_lemeng__x assert_lemeng__y"
# C. 自己这轮失败，但 run_results 已被并发 job 覆盖（args.select 不是本轮的）⇒ 不猜、不重试别人的节点
printf '%s\n' '{"args":{"select":["fct_order_event"],"which":"build"},"results":[{"unique_id":"test.assert_fct_order_event_grain_unique","status":"fail"}]}' > "$RR"
STUB_DBT_FAIL=1
STUB_DBT_KEEP_RESULTS=1
st=$(run_mat hourly_fail_foreign)
STUB_DBT_FAIL=0
STUB_DBT_KEEP_RESULTS=0
check "★ 重试名单：失败但名单是别人的 ⇒ 退出码 1（不拿别人的节点把自己的失败洗绿）" sh -c '[ "$1" = 1 ]' _ "$st"
check "重试名单：失败但名单是别人的 ⇒ 报「解析不出失败节点」" \
  sh -c 'grep -q "退出码非 0 且解析不出失败节点" "$1"' _ "$STUB_E2E/hourly_fail_foreign/err"
check "重试名单：失败但名单是别人的 ⇒ 没去跑别人的失败节点" \
  sh -c '! grep -Fq -- "--select assert_fct_order_event_grain_unique" "$1"' _ "$STUB_E2E/hourly_fail_foreign/state/calls.log"
check "重试名单：失败但名单是别人的 ⇒ 只跑了一次 dbt" \
  sh -c '[ "$(grep -c "run --rm" "$1")" = 1 ]' _ "$STUB_E2E/hourly_fail_foreign/state/calls.log"
# D. run_results 不带 args（形状判不了归属）⇒ 保持旧行为：照样取名单重试，别把节点级重试静默关掉
rm -f "$RR"
STUB_DBT_FAIL_ONCE=1
STUB_DBT_FAILED_NODES=assert_lemeng__x
STUB_DBT_RESULTS_NO_ARGS=1
st=$(run_mat hourly_retry_noargs)
STUB_DBT_FAIL_ONCE=0
STUB_DBT_FAILED_NODES=''
STUB_DBT_RESULTS_NO_ARGS=0
check "重试名单：run_results 形状判不了 ⇒ 仍按旧逻辑重试自己的失败节点" LOG_GREP hourly_retry_noargs "--select assert_lemeng__x"
check "重试名单：run_results 形状判不了 ⇒ 重试后退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
unset SCOPE_FIXTURE HOURLY_SELECT_FIXTURE
# 静态接线：两档重试循环都经 mat_retry_nodes（rc + 本轮选择器），解析器不再被内联直调
check "重试名单：hourly / tables 两档都经 mat_retry_nodes（带 rc 文件与本轮 --select）" \
  sh -c '[ "$(printf "%s\n" "$1" | grep -Fc "mat_retry_nodes \"\$_rc\" \"\$_select\"")" = 2 ]' _ "$SRC_CONTENT"
check "重试名单：mat_retry_nodes 里 rc=0 先返回（不读共享 run_results）" \
  sh -c 'printf "%s\n" "$1" | grep -Fq "mat_retry_nodes() {" && printf "%s\n" "$1" | grep -Fq "[ \"\$(cat \"\$1\" 2>/dev/null)\" = 0 ] && return 0"' _ "$(extract mat_retry_nodes)"

# 失败路径：dbt 非零 ⇒ 仍 MATERIALIZE_FAILED:dbt_build，且**零落账**（status 只有 'ok'，失败不写行）
STUB_DBT_FAIL=1
st=$(run_mat fail)
STUB_DBT_FAIL=0
check "落账：dbt 非零 ⇒ 退出码 1" sh -c '[ "$1" = 1 ]' _ "$st"
check "落账：dbt 非零 ⇒ MATERIALIZE_FAILED:dbt_build 契约字面量不变" sh -c 'grep -q "MATERIALIZE_FAILED:dbt_build" "$1"' _ "$STUB_E2E/fail/err"
check "落账：dbt 非零 ⇒ 不向仓写任何 load_log（INSERT 不在场）" sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/fail/state/calls.log" "INSERT INTO data.load_log"
check "落账：dbt 非零 ⇒ 连建表也不做（一行都不写）" sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/fail/state/calls.log" "CREATE TABLE IF NOT EXISTS data.load_log"

# ★ 改判（2026-11-07，#1537）：无汇总行从「照常成功」改为「noop 失败」。
# 旧判据的理由是「新鲜度缺数 ≠ 整个 job 翻车」，但它把**无法证明真的建了东西**当成了成功：
# dbt 空跑恰恰就是「退出 0 + 无汇总行」这一形状，于是假绿与解析失败不可区分。现在两者都判红，
# 由 `mat_log_has_build` 统一收口（宁可红，也不报一个没物的 MATERIALIZE_OK）。
STUB_DBT_NO_SUMMARY=1
st=$(run_mat nosum)
STUB_DBT_NO_SUMMARY=0
check "落账：dbt 无汇总行 ⇒ 退出码 1（不能证明真的建了东西）" sh -c '[ "$1" = 1 ]' _ "$st"
check "落账：dbt 无汇总行 ⇒ MATERIALIZE_FAILED:noop" sh -c 'grep -q "MATERIALIZE_FAILED:noop" "$1"' _ "$STUB_E2E/nosum/err"
check "落账：dbt 无汇总行 ⇒ 零落账（不再插 NULL 水位）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/nosum/state/calls.log" "INSERT INTO data.load_log"

# ★ #1537 全量档：域选择器空匹配（`Nothing to do.`）⇒ 该域不落账，整体判 noop
STUB_DBT_NOOP=1
st=$(run_mat noop)
STUB_DBT_NOOP=0
check "全量空跑 ⇒ 退出码 1" sh -c '[ "$1" = 1 ]' _ "$st"
check "全量空跑 ⇒ MATERIALIZE_FAILED:noop 且点名域" \
  sh -c 'grep -q "MATERIALIZE_FAILED:noop" "$1" && grep -q "lemeng" "$1"' _ "$STUB_E2E/noop/err"
check "全量空跑 ⇒ 零落账（不写 load_log）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/noop/state/calls.log" "INSERT INTO data.load_log"
check "全量空跑 ⇒ 末行不是 MATERIALIZE_OK" \
  sh -c '! tail -n 1 "$1" | grep -qx "MATERIALIZE_OK"' _ "$STUB_E2E/noop/out"

# ★ #3246 audit 档空转防护（与 backfill 档对齐）：dbt 退出 0 但不许假绿
# ① 选择器匹配 0 节点（Nothing to do）→ MATERIALIZE_FAILED:noop，非零退出，日志无 MATERIALIZE_OK
SCOPE_FIXTURE=audit
STUB_DBT_NOOP=1
st=$(run_mat audit_noop)
STUB_DBT_NOOP=0
check "audit 空转（Nothing to do）⇒ 退出码 1" sh -c '[ "$1" = 1 ]' _ "$st"
check "audit 空转（Nothing to do）⇒ MATERIALIZE_FAILED:noop" sh -c 'grep -q "MATERIALIZE_FAILED:noop" "$1"' _ "$STUB_E2E/audit_noop/err"
check "audit 空转（Nothing to do）⇒ 日志无 MATERIALIZE_OK" sh -c '! grep -q "MATERIALIZE_OK" "$1"' _ "$STUB_E2E/audit_noop/out"
# ② Done. PASS=0 汇总行（dbt 退出 0）→ 同样判 noop，不许 MATERIALIZE_OK
STUB_DBT_PASS0=1
st=$(run_mat audit_pass0)
STUB_DBT_PASS0=0
check "audit PASS=0 汇总 ⇒ 退出码 1" sh -c '[ "$1" = 1 ]' _ "$st"
check "audit PASS=0 汇总 ⇒ MATERIALIZE_FAILED:noop" sh -c 'grep -q "MATERIALIZE_FAILED:noop" "$1"' _ "$STUB_E2E/audit_pass0/err"
check "audit PASS=0 汇总 ⇒ 日志无 MATERIALIZE_OK" sh -c '! grep -q "MATERIALIZE_OK" "$1"' _ "$STUB_E2E/audit_pass0/out"
# ③ 正常 PASS>0 → 仍 MATERIALIZE_OK（防改过头）
st=$(run_mat audit_ok)
check "audit 正常（PASS>0）⇒ 退出码 0" sh -c '[ "$1" = 0 ]' _ "$st"
check "audit 正常（PASS>0）⇒ 末行 MATERIALIZE_OK scope=audit" sh -c 'tail -n 1 "$1" | grep -qx "MATERIALIZE_OK scope=audit"' _ "$STUB_E2E/audit_ok/out"
unset SCOPE_FIXTURE

# 落账本身失败（psql 非零）：告警不翻车——退出码契约维持三态（0/missing_env/dbt_build）
STUB_EXEC_FAIL=1
st=$(run_mat warn)
STUB_EXEC_FAIL=0
check "落账：psql 失败 ⇒ 物化仍退出 0（记账失败不 retry 整个 build）" sh -c '[ "$1" = 0 ]' _ "$st"
check "落账：psql 失败 ⇒ stderr 有告警（降级可见，不是静默）" sh -c 'grep -q "load_log 落账失败" "$1"' _ "$STUB_E2E/warn/err"
check "落账：psql 失败 ⇒ 末行仍 MATERIALIZE_OK" sh -c 'tail -n 1 "$1" | grep -qx "MATERIALIZE_OK"' _ "$STUB_E2E/warn/out"

# 域身份（DATA_PLANE_DOMAINS）缺配 ⇒ **响亮失败**，不许猜一个默认域：
# 猜 `lemeng` 会让漏配的新面静默 build 乐檬模型（反向泄漏）；空串则 dbt 侧解析出 0 个模型、
# 退出 0、照打 MATERIALIZE_OK（2026-10-17 实测的假绿）⇒ 空即停（docs/architecture.md §2.5）。
DOMAINS_FIXTURE=''
st=$(run_mat nodom)
check "域身份：DATA_PLANE_DOMAINS 缺配 ⇒ 退出码 1（fail-closed，不猜默认域）" sh -c '[ "$1" = 1 ]' _ "$st"
check "域身份：缺配 ⇒ MATERIALIZE_FAILED:missing_env 且点名该键" \
  sh -c 'grep -q "MATERIALIZE_FAILED:missing_env" "$1" && grep -q "DATA_PLANE_DOMAINS" "$1"' _ "$STUB_E2E/nodom/err"
check "域身份：缺配 ⇒ 不起 dbt 容器（守卫在 docker run 之前）" \
  sh -c '! grep -Fq "run --rm" "$1"' _ "$STUB_E2E/nodom/state/calls.log"
check "域身份：值经 -e 透传进 dbt 容器（键名形态，值不进 argv）" LOG_GREP ok "-e DATA_PLANE_DOMAINS"
unset DOMAINS_FIXTURE

# 多域 + 其中一个域红：**红的域不落账、绿的域照常落账、整体仍 exit 1**。
# 这是本条改动存在的**全部理由**：`data.load_log` 是全部 relation 新鲜度的单一水位来源，
# 改动前一个模型红 = 所有 relation 的 data_as_of 一起停（2026-10-17 一天内实测两次）。
DOMAINS_FIXTURE='lemeng,forms'
STUB_DBT_FAIL_DOMAINS=forms
st=$(run_mat partial)
STUB_DBT_FAIL_DOMAINS=''
check "拆半径：一个域红 ⇒ 整体仍退出 1（响亮，不被静默吞掉）" sh -c '[ "$1" = 1 ]' _ "$st"
check "拆半径：失败字面量仍是 MATERIALIZE_FAILED:dbt_build 且点名红域" \
  sh -c 'grep -q "MATERIALIZE_FAILED:dbt_build" "$1" && grep -q "forms" "$1"' _ "$STUB_E2E/partial/err"
check "拆半径：**绿域照常落账**（lemeng 的表有水位行 —— 改动前这里会是零行）" \
  LOG_GREP partial "VALUES ('stg_lemeng_a', "
check "拆半径：**红域不落账**（forms 的表没有水位行）" \
  sh -c '! grep -Fq "$2" "$1"' _ "$STUB_E2E/partial/state/calls.log" "stg_forms_submission"
check "拆半径：末行不是 MATERIALIZE_OK（失败不被末行掩盖）" \
  sh -c '! tail -n 1 "$1" | grep -qx "MATERIALIZE_OK"' _ "$STUB_E2E/partial/out"
check "拆半径：两个域各起一次 dbt 容器（逐域跑，不是一次全量）" \
  sh -c '[ "$(grep -c "run --rm" "$1")" = 2 ]' _ "$STUB_E2E/partial/state/calls.log"
unset DOMAINS_FIXTURE


# ── audit 档判据（#3202）：空转判红 + 红绿探针的解析面 ─────────────────────────────
AS=$(extract audit_summary); AF=$(extract audit_failed_tests); AN=$(extract audit_is_noop)
eval "$AS"; eval "$AF"; eval "$AN"
T=$(mktemp); trap 'rm -f "$T"' EXIT
printf '\033[0m06:04:43  Done. PASS=97 WARN=2 ERROR=2 SKIP=0 TOTAL=101\n' > "$T"
check "audit_summary 取 Done. 之后的汇总（去掉时间戳/ANSI 前缀）" \
  sh -c '[ "$1" = "PASS=97 WARN=2 ERROR=2 SKIP=0 TOTAL=101" ]' _ "$(audit_summary "$T")"
# ⚠️ 这三个必须在**当前 shell** 判（`sh -c` 的子进程里没有抽出来的函数；
#    用 `sh -c '! f'` 会因 command not found → 非零 → `!` → 假通过，实测踩过）。
printf 'The selection criterion x does not match any enabled nodes\nNothing to do.\n' > "$T"
if audit_is_noop "$T"; then ok "★ 空转（选择器无匹配）判红——旧行为会照打 MATERIALIZE_OK"
else bad "★ 空转（选择器无匹配）判红"; fi
printf 'Nothing to do.\n' > "$T"
if audit_is_noop "$T"; then ok "★ 只有 Nothing to do 也判空转"; else bad "★ 只有 Nothing to do 也判空转"; fi
printf '06:04:43  Done. PASS=97 WARN=2 ERROR=2\n' > "$T"
if audit_is_noop "$T"; then bad "有 Done. PASS= 则不算空转"; else ok "有 Done. PASS= 则不算空转"; fi
printf 'Completed successfully\n06:04:43  Done. PASS=0 WARN=0 ERROR=0 SKIP=0 TOTAL=0\n' > "$T"
if audit_is_noop "$T"; then ok "★ Done. PASS=0 判空转（#3246：旧行为会照打 MATERIALIZE_OK）"; else bad "★ Done. PASS=0 判空转"; fi
printf 'Done. PASS=0 WARN=0 ERROR=0 SKIP=0 TOTAL=0\nDone. PASS=3 WARN=0 ERROR=0 SKIP=0 TOTAL=3\n' > "$T"
if audit_is_noop "$T"; then bad "末行 Done. PASS>0 不算空转（取最后一行汇总）"; else ok "末行 Done. PASS>0 不算空转（取最后一行汇总）"; fi
printf 'x\n  Failure in test audit_lemeng__goal__a (tests/lemeng/audit_lemeng__goal__a.sql)\n  Failure in test audit_lemeng__goal__a (dup)\n  Database Error in test audit_lemeng__goal__b (tests/lemeng/audit_lemeng__goal__b.sql)\n' > "$T"
check "audit_failed_tests 去重并列出失败/出错的测试名" \
  sh -c '[ "$1" = "audit_lemeng__goal__a audit_lemeng__goal__b " ]' _ "$(audit_failed_tests "$T")"

# MT_KEEP=1：保留桩目录（排障用——用例的 out/err/calls.log 都在里面）
if [ "${MT_KEEP:-0}" = 1 ]; then echo "materialize.test.sh: 桩目录保留在 $STUB_E2E" >&2; else rm -rf "$STUB_E2E"; fi

echo
echo "materialize.test.sh: pass=$PASS fail=$FAIL"
[ "$FAIL" = 0 ] || exit 1
