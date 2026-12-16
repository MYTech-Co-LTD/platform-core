{#
  item_code_monthly(lower_bound=none) — 集团商品月榜的**唯一口径实现**
  （四条腿聚合 + item_code 身份键兜底 + 品牌列；粒度 = period × item_code，bizday = 当月 1 号）。

  两个消费方，窗口不同、口径必须相同（改一处两边都变）：
    · `mart_item_code_monthly` —— 日档全史表，每天 02:30 由 data.dbt_tables 全量重建；不传下界。
    · `mart_item_code_month_open` —— 近两个月增量，挂 retail_derived 小时车道；
      下界 = 上月 1 号（编译期字面量），四条腿各加 `where bizday >= <下界>`。

  `lower_bound` 必须是 SQL 日期表达式。要它真正省扫描就得是字面量（2026-12-16 执行器实测：
  fct_retail_item_sale 773 万行、无索引，带字面量下界只让近两个月的行进聚合）。

  **主体列 `org` 不在宏里**：由各模型自己包一层 `select {{ subject_org() }} as org, q.* from ( … ) q`。
  门禁规则 ⑩（check-data-models）要求模型文件里看得见 `as org`——行级授权的谓词恒拼 `WHERE org = …`，
  这一列在不在必须是静态可见的，不能藏在宏里。
#}
{% macro item_code_monthly(lower_bound=none) %}
with item_dim as (
    select system_book, item_num::varchar as item_num, item_code, item_name
    from {{ ref('dim_item_latest') }}
),

brand as (
    select system_book, brand_name
    from {{ ref('dim_brand') }}
),

-- 四条腿先各自聚合到 (月, 账套, 商品号)，再统一 pivot：商品号在不同 mart 里类型不同
-- （text / bigint / integer，2026-12-06 实测），这里一律 cast 成 varchar 再 join。
legs as (
    select
        {{ month_key('bizday') }} as period,
        system_book::varchar as system_book,
        item_num::varchar as item_num,
        'sale_amount'::varchar as measure,
        sum(net_amount)::numeric(20,4) as value
    from {{ ref('fct_retail_item_sale') }}
    {% if lower_bound %}
    where bizday >= {{ lower_bound }}
    {% endif %}
    group by 1, 2, 3

    union all
    select
        {{ month_key('bizday') }}, system_book::varchar, item_num::varchar, 'sale_profit',
        sum(profit_money_no_coupon)::numeric(20,4)
    from {{ ref('fct_retail_item_profit') }}
    {% if lower_bound %}
    where bizday >= {{ lower_bound }}
    {% endif %}
    group by 1, 2, 3

    union all
    select
        {{ month_key('bizday') }}, system_book::varchar, item_num::varchar, 'out_amount',
        sum(r_net)::numeric(20,4)
    from {{ ref('fct_transfer_item') }}
    {% if lower_bound %}
    where bizday >= {{ lower_bound }}
    {% endif %}
    group by 1, 2, 3

    union all
    select
        {{ month_key('bizday') }}, system_book::varchar, item_num::varchar, 'out_profit',
        sum(g_gross)::numeric(20,4)
    from {{ ref('fct_transfer_item') }}
    {% if lower_bound %}
    where bizday >= {{ lower_bound }}
    {% endif %}
    group by 1, 2, 3
),

joined as (
    select
        l.period,
        coalesce(nullif(d.item_code, ''), '#num:' || l.item_num) as item_code,
        coalesce(d.item_name, '未登记商品 ' || l.item_num)       as item_name,
        b.brand_name,
        l.measure,
        l.value
    from legs l
    left join item_dim d
      on d.system_book = l.system_book
     and d.item_num = l.item_num
    left join brand b
      on b.system_book = l.system_book
),

names as (
    select period, item_code, max(item_name) as item_name
    from joined
    group by 1, 2
),

brands as (
    select period, item_code, string_agg(brand_name, '、' order by brand_name) as brand_names
    from (select distinct period, item_code, brand_name from joined where brand_name is not null) x
    group by 1, 2
),

pivot as (
    select
        period,
        item_code,
        sum(case when measure = 'sale_amount' then value else 0 end)::numeric(20,4) as sale_amount,
        sum(case when measure = 'sale_profit' then value else 0 end)::numeric(20,4) as sale_profit,
        sum(case when measure = 'out_amount'  then value else 0 end)::numeric(20,4) as out_amount,
        sum(case when measure = 'out_profit'  then value else 0 end)::numeric(20,4) as out_profit
    from joined
    group by 1, 2
)

select
    p.period,
    (p.period || '-01')::date as bizday,
    p.item_code,
    n.item_name,
    coalesce(b.brand_names, '—') as brand_names,
    p.sale_amount,
    p.sale_profit,
    p.out_amount,
    p.out_profit
from pivot p
left join names n
  on n.period = p.period and n.item_code = p.item_code
left join brands b
  on b.period = p.period and b.item_code = p.item_code
{% endmacro %}
