{#
  month_key(expr) — 日期 → 'YYYY-MM' 月键，**PG 与 DuckDB 双引擎可用**。

  为什么需要：pg_duckdb 把「只引用 DuckDB 表」的查询整条路由进 DuckDB，而 **DuckDB 没有
  `to_char`**（2026-12-05 `mart_outbound_category` 建表即红：`Scalar Function with name
  to_char does not exist`）；PG 又没有 `strftime`。既有 goals/lemeng 模型里的
  `to_char(date_trunc('month', …), 'YYYY-MM')` 能跑，是因为那些查询由 PG 规划（例：
  `mart_goal_breakdown_live` 用了 PG 专属的 `DISTINCT ON`，照样建成）。一个查询会被哪个引擎
  规划取决于它引用了什么 ⇒ 会变。要跨引擎稳定就用本宏。

  `extract(…)::text`：PG ≥14 回 numeric、DuckDB 回整数，月份不带前导零 ⇒ `lpad(…, 2, '0')` 补齐。

  ⚠️ 别靠读代码猜引擎：同一次合并里 `mart_goal_category_live` 用了 DuckDB 不认的复合 interval
  `'1 month - 1 day'` 却照样建成。哪个引擎规划以**执行器里真跑**为准（静态门禁一个都抓不到，
  CI 也不编译 dbt）。
#}
{% macro month_key(expr) -%}
(extract(year from date_trunc('month', {{ expr }}))::text || '-' || lpad(extract(month from date_trunc('month', {{ expr }}))::text, 2, '0'))
{%- endmacro %}
