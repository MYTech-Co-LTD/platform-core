{#
  recent_period_key() / recent_period_start() — 目标看板「现算视图」服务的**近期下界**（上月，上海时钟）。

  为什么是编译期字面量：现算视图每次查询都要扫两张事实表（普通 PG 堆表、无索引，全史约 15 万 / 20 万行）。
  下界是字面量 ⇒ 扫描时就把九成以上的历史行滤掉，只有近期的行（约 1 万行）进入后面的聚合。
  2026-12-16 真库实测：带字面量下界 ~46 ms/查询，不带 ~355 ms。

  为什么取「上月」而不是「当月」：跨月当天 00:00–09:40 日档还没重建，现算视图（昨天建的）必须已经
  覆盖新的月份 ⇒ 下界往前多留一个月；顺带上月（通常还没封版）也走现算。
  早于下界的未冻结期（历史期、管理员重开的旧期）由活表兜底。
  生效视图的分区条件与本宏同源，二者总是一起重建。

  +8h 的约定与 compile_time_month 同源（run_started_at 是 UTC，+8h 得沪时钟）。
#}
{% macro recent_period_key() -%}
{%- set base = (run_started_at + modules.datetime.timedelta(hours=8)).date() -%}
{%- set first_this = base.replace(day=1) -%}
{%- set first_prev = (first_this - modules.datetime.timedelta(days=1)).replace(day=1) -%}
'{{ first_prev.strftime('%Y-%m') }}'
{%- endmacro %}

{% macro recent_period_start() -%}
{%- set base = (run_started_at + modules.datetime.timedelta(hours=8)).date() -%}
{%- set first_this = base.replace(day=1) -%}
{%- set first_prev = (first_this - modules.datetime.timedelta(days=1)).replace(day=1) -%}
date '{{ first_prev.strftime('%Y-%m-%d') }}'
{%- endmacro %}
