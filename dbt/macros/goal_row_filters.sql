{#
  goal_row_filters.sql —— 目标**取数面**的行域谓词（单一事实源）。

  ## 为什么需要它（2026-12-06，#3166 后续实测）

  目标表单 v4 起，一次提交在 payload 里写**多层级**的行：`level ∈ {store, region_l2, war_zone,
  total, category}`，非门店层级的 `branch_num` 写哨兵 `__ALL__`（新键空间的「该维不适用」）。
  而门店级目标的消费者（staging / mart / 对账）按**旧键空间**「branch_num 唯一」写，
  于是 57 条区域/合计行被 `distinct on (period, branch_num)` 压成 1 行、actual 恒 0
  ⇒ 四条 goal 审计自 2026-12-05 起数额级不符（复算 4,697 万 vs 物化 11.9 万）。

  ⇒ 谓词**只在这里写一次**：staging（生成物）与对账测试都调它，任何一侧漂移都会被
    `dbt/tests/goals/assert_*` 或对账本身抓住。

  ## 谓词为什么是双条件（数据钉死的，别简化）

  - **不能白名单 `level = 'store'`**：2026-12 有 1,191 行**没有 level** 却带真实门店号
    （v3 时期提交）⇒ 白名单会把它们全丢掉，门店目标直接消失。
  - **不能只判 branch 非哨兵**：未来新增层级若漏写 `__ALL__`，会以真实键漏进来。
  ⇒ 两个条件同时成立才收：`branch 是真键` **且** `level 是 store 或缺失`。

  ## 调用方

  - `dbt/models/goals/stg_goal_values__monthly_store_sale[_all].sql`（生成物，见
    `scripts/gen-goal-achievement.mjs` 的 row_filter 分支）
  - `dbt/tests/lemeng/audit_lemeng__goal__monthly_store_sale*_rate.sql`（对账复算侧）
#}

{% macro goal_store_row_predicate(branch_expr, level_expr) %}
      {{ branch_expr }} is not null
  and {{ branch_expr }} <> ''
  and {{ branch_expr }} <> '__ALL__'
  and coalesce({{ level_expr }}, 'store') = 'store'
{% endmacro %}
