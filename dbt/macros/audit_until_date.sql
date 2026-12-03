{#
  audit_until_date() —— 对账的**日期上界**（不含）：上海今天 − 2 天。

  为什么不是「今天」（2026-11-18 定案，issue #2481 之外的根因修复）：
  白天 09:00–23:00，**T-1 被 15 个 L0 每小时重采**（`branch.expense` :32、`transfer.*` :36/:42、
  `wholesale.*` :22/:28 …），**T-2 被库存快照每小时重采**（`:12`）。审计的 mart 是「建表那一刻」的湖，
  审计的复算侧是「读的那一刻」的湖 ⇒ 比 T-1/T-2 就是**拿旧 mart 比新湖**，必红且细节随重写漂移
  （2026-11-18 run 6609 库存 T-2 18,100 行、run 6628 费用 T-1 7/59 行两次不同）。

  ⇒ 审计只比**不再被小时级重采的日子**：`bizday < (上海今天 − 2)`，即 T-3 及更老。
  最近两天的新鲜度/缺数由 `data.monitor` 的 `missing`/`stale` 与水印负责，不用审计兜。
#}
{% macro audit_until_date() %}
{{ shanghai_days_ago(2) }}
{% endmacro %}

{#
  sealed_period_cutoff() —— **已封版月份的上界（不含）**：`period < 本值` 的月份才可比对。

  为什么不能用 `compile_time_month()`（今天所在月）：达成模型按**整月**聚合，而复算侧截至
  `audit_until_date`（今天−2）⇒ 「刚结束、但最后两天仍落在窗口外」的月份两侧必然不等。
  2026-12-02 实测：`sale_rate` / `outbound_rate` 各差 1 行，差额 5,960.00 正好等于门店 153 的
  11-30 销售额（12-04 窗口滑过月末后自愈，但每月 1–3 号都会复发）。

  推导：某月已封 ⇔ 该月最后一天 < 今天−2 ⇔ `月份 < month(今天−2)`。编译期求值，保持字面量
  （pg_duckdb 的文件裁剪只认字面量，同 `audit_until_date` 的理由）。

  ⚠️ 副作用必须可见：被排除的月份由 `audit_lemeng__goal__sealed_deferral.sql`（severity=warn）
  逐月列出并存进 `dbt_test__audit` —— **不许把「跳过」当成「通过」**（本仓对空转绿的红线）。
#}
{## 空白控制必须有：宏会出现在**行内**位置，也会出现在 SQL 行注释里（`-- … {{ }}`）。
#   不带 `-` 时输出以换行开头 ⇒ 字面量被甩到下一行，在注释上下文里就成了一条裸语句：
#   `syntax error at or near "'2026-11'"`（2026-12-02 真机，sale_rate 那条审计）。 ##}
{% macro sealed_period_cutoff() -%}
{{ compile_time_month(-2) }}
{%- endmacro %}

{#
  audit_month_start() / audit_month_end() —— **月度对账的整月窗口**（半开 `[start, end)`）。

  用途：被审 mart 的 grain 是**月**（如 `fct_purchase_concentration.bizday` = 月初 1 号）时，
  日窗口（today−10）与整月桶结构性不可比——物化侧那一行 `bizday=11-01` 会被 `>= 11-23`
  整个滤掉，对账在空集上「通过」或恒红（#1750 首次踩、#2455 分族时复发、#3038 收口）。
  月度审计必须用整月窗口，且整月窗口不能再放回日窗口族。

  窗口边界沿用 `sealed_period_cutoff()` 的封版规则（**编译期**求值，保持字面量，理由同
  `audit_until_date`）：
    · `end`   = `month(今天−2)` 的 1 号（该月最后一天 < 今天−2 的月份才封版）；
    · `start` = 上一个月的 1 号。
  即每次审「最后一个已封版月」：12-03 审 11 月；12-01/02 仍审 10 月（11-30 还在 T-1/T-2
  重采窗内），12-03 起自动滚到 11 月。

  ⚠️ 上界仍要与 `audit_until_date()` 取 `least()`：两条契约（T-3 不追新 + 整月可比）都要在，
  静态门禁按 CTE 块检查 `audit_until_date` 是否出现。

  空白控制理由同 `sealed_period_cutoff`（行内调用；不带 `-` 会把字面量甩成裸语句）。
#}
{% macro audit_month_end() -%}
{%- set cutoff = (run_started_at + modules.datetime.timedelta(hours=8)).date() - modules.datetime.timedelta(days=2) -%}
date '{{ cutoff.replace(day=1).strftime('%Y-%m-%d') }}'
{%- endmacro %}

{% macro audit_month_start() -%}
{%- set cutoff = (run_started_at + modules.datetime.timedelta(hours=8)).date() - modules.datetime.timedelta(days=2) -%}
{%- set start = (cutoff.replace(day=1) - modules.datetime.timedelta(days=1)).replace(day=1) -%}
date '{{ start.strftime('%Y-%m-%d') }}'
{%- endmacro %}
