{#
  region_asof —— 战区归属的**唯一取法**（2026-12-02 立，#4）。

  ── 为什么要有这个宏 ──────────────────────────────────────────────────────────────
  「一个事实属于哪个战区」这条规则曾在**三处各写一遍，而且互相不同**：

    · `dim_lemeng_branch` 头注：`latest snapshot ≤ bizday`（as-of）——设计意图；
    · `fct_hq_outbound`：`order by snapshot desc`（建表当时的最新；增量 ⇒ 旧日期被冻住）；
    · 审计 `audit_lemeng__contribution__region_net`：当前最新快照（与事实的时间基准无关）。

  结果是 11,756 行（8.5%）的区域归属与任一方的定义都对不上。**三份定义必然漂**，
  所以规则收在这里一处，消费方一律 `ref` 本宏。

  ── 规则（2026-12-02 用户确认）────────────────────────────────────────────────────
  1. **as-of**：取 `snapshot ≤ bizday` 的最后一个快照；
  2. **截断**：`bizday` 早于该门店的首个快照时，用**最早快照**并标 `clamped`
     —— 维只有 67 天历史（起于 2026-09-26），而事实有 26 个月；那 96% 的历史
     没有「当时战区」这个事实，只能显式约定，不能留空、也不能装作知道；
  3. 维里**没有这家门店**（如批发幻影 `branch_num=99`）⇒ 返回 null，由调用方决定回落
     （`fct_contribution` 回落 `o.region_id`，保持幻影战区语义不变）。

  ── 用法 ──────────────────────────────────────────────────────────────────────────
  `{{ region_asof_intervals("ref('dim_lemeng_branch')") }}` 或
  `{{ region_asof_intervals("read_parquet('s3://…/dim_branch/…')") }}`（审计侧用后者，
  与事实侧同一个宏 ⇒ 定义只有一处）。

  产出的区间表按 `(system_book, branch_num)` 分区、`[valid_from, valid_to)` 半开：

    valid_from = 1900-01-01  ⇒ 该行是「截断」段（`region_source='clamped'`）

  ⚠️ 用 `lead()` 手工造区间而**不用 ASOF JOIN**：pg_duckdb 的规划器对 ASOF 支持未验，
  而窗口函数在两边都跑得通（审计侧读 parquet、事实侧读 mart）。宁可多一层 CTE，不赌引擎特性。
#}

{% macro region_asof_intervals(source) %}
  select
      system_book,
      branch_num,
      case
        when snapshot = min(snapshot) over (partition by system_book, branch_num)
          then date '1900-01-01'
        else snapshot
      end as valid_from,
      lead(snapshot) over (partition by system_book, branch_num order by snapshot) as valid_to,
      -- 该门店自己的首个快照日：标签要用它判「早于首快照」，不能用 valid_from=1900 代替
      -- （第一个区间同时含「首快照当天」那一段真实 as-of；2026-12-02 实测门店 271 被误标 clamped）。
      min(snapshot) over (partition by system_book, branch_num) as first_snapshot,
      region_id
    from {{ source }}
{% endmacro %}

{#
  归属来源标签：给报表一眼看出「这段是约定归属」还是「当时确实如此」。
  必须传营业日表达式 —— clamped 的判据是「营业日早于**该门店**首个快照」，不是「落在第一个区间」：
  每家店进维的时间不同（有的 2026-09-26，有的 09-30 才开），首日当天维里已有它，属于 as-of。
#}
{% macro region_source_expr(interval_alias, bizday_expr) %}
  case
    when {{ interval_alias }}.region_id is null then 'unmapped'
    when {{ bizday_expr }} < {{ interval_alias }}.first_snapshot then 'clamped'
    else 'asof'
  end
{% endmacro %}
