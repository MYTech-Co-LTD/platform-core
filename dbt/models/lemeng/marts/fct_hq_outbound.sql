{{
    config(
        materialized='incremental',
        unique_key=['outbound_key'],
        incremental_strategy='delete+insert',
        on_schema_change='sync_all_columns'
    )
}}
-- fct_hq_outbound.sql — 总仓出库构件长表（W1 2026-10-12；口径模型，layered ④：**口径在这里定义一次**）。
--
-- 【它为什么存在】客户公共定义 R（出库净额）= D01 配送 + D02 批发 − D03 批发退货，**跨三份湖表**；
--   L1 的 select_sql 只允许单 FROM（scripts/sync-data-semantics.mjs 的 deriveRelation 硬约束）⇒
--   跨模型聚合必须落成**一张 marts 长表**（sync 错误文案原话：跨模型聚合属 marts 层的活）。
--   本表即 R/C/G 构件的唯一落点（dbt/README.md §5.1 构件列约定表 transfer/wholesale 行）。
--
-- 【粒度】(system_book, bizday, domain, branch_num, region_id, **client_fid**)——被
--   assert_fct_hq_outbound_grain_unique 钉住。
--   ⚠️ **client_fid 是 2026-10-17 加的第 6 键**（#744「客户级费用后贡献」的前置）：
--     · `wholesale` 行的对象是**批发客户**，客户号来自 `stg_lemeng_wholesale_out.client_fid`
--       （真机实测 2140/2140 非空、105 个客户，形如 `003120990000212`）；
--     · `transfer` 行的对象是**门店**（收货店），没有客户 ⇒ `client_fid` **恒 NULL**；
--     · NULL 在 GROUP BY 里归为一组，所以 transfer 行的粒度不受影响。
--   ⚠️ 扩键的直接后果：**批发侧的每一行不再按 (账套,日,门店) 合并，而是按客户拆开**。
--     需要旧口径的消费方（如 fct_contribution）必须自己把 client_fid 聚合掉。
--   domain ∈ {'transfer','wholesale'}：客户文档 01-01 明令「不将内部配送与（批发）相加为同一口径再下钻」
--   之前先分域；branch_num=收货门店（transfer=调入店，wholesale=单头门店）；region_id=战区（X01）。
--
-- 【基面（口径，改这里必须先改 l1_metrics.yml 的 definition——口径先行）】
--   · transfer：state_code=3（审核）且 out_branch_num=99（总仓发货）且 branch_num <> out_branch_num
--     （排除店间直调——客户文档 01-01「不得混入店间调拨」）。
--   · wholesale：全部湖上单（管线请求侧已筛审核态 state_codes=[3]）；退货（D03）只在这里扣，
--     **与 D02 负金额红字不得重复扣**（客户文档 D03 边界；观测面 = lemeng:transfer:negative_order_count）。
--
-- 【R 构件的口径决定（裁8，experimental 的事由）】
--   · transfer 侧 R = Σ 行级 out_money（总部结算口径；列契约 description 载「工单金额依据的源」）。
--     客户公式的 D01.total_money 是**单头随行冗余**——行级相加重复计，不可用；两口径的差（含税总额 vs
--     实际调出）由真机对拍勾稽。**待客户回签裁8 前全部指标 experimental**。
--   · wholesale 侧 R = Σ per_order max(total_money)（v2 补采的单头列）− Σ 退货单头 total_money。
--     ⚠️ per_order 级 join 退货会因「一单多次退货」放大 ⇒ 先各自聚到店日再相减（本文件实现形态，
--     **别改回行级 join**）。C 同构（cost_money / subtotal）。
--   · D03 A 阶段恒空集：退货侧 sum 为空集时 coalesce 0——空是合法业务态，不是缺数。
--
-- 【region_id 取法（2026-12-02 订正，#3006）】X01（战区生效期映射，客户填）未就位 ⇒ 从门店维的
--   **每日快照**按 as-of 取：`snapshot ≤ 营业日` 的最后一个快照（唯一规则在 `dbt/macros/region_asof.sql`，
--   早于该门店首个快照则截断到最早快照）。此前是「取当前最新快照」——那正是客户文档 D12 边界警告的
--   「历史战区套当前档案」；且本模型是增量（只建近 10 天），旧日期上的「当时最新」会被**冻住**，
--   既不是 as-of 也不是当前（实测 `fct_contribution` 11,756 行错位、两条审计各红 1650+ 行）。
--   未映射 → 0（「未映射单列」，客户文档原则「未映射单列，不分摊」）；批发行的 branch_num=99 回落成
--   幻影战区 9046 的既存边界不变（见 `fct_outbound_region` 头注）。
--   ⚠️ 改了历史归属之后必须做一次**按月分块**的重述（`data.mart_restate`）：本模型增量窗口够不到旧日期。
--
-- 【org】主体列由 subject_org 宏注入常量（规则 ⑩ 单一形状），不透传、不进 GROUP BY。
-- 【精度】::numeric(20,2)——pg_duckdb 无精度 numeric 跨引擎拒算（fct_retail_sale 头注详）。
with transfer_lines as (
    select
        system_book,
        bizday,
        branch_num,
        order_no,
        sum(out_money)::numeric(20,2) as r_money,
        sum(subtotal)::numeric(20,2)  as c_money,
        count(*)                      as line_count
    from {{ ref('stg_lemeng_transfer_out') }}
    where state_code = 3
      and out_branch_num = 99
      and branch_num <> out_branch_num
    {% if is_incremental() %}
      and bizday >= {{ cutoff_or_backfill(10) }}
      {{ backfill_to() }}
    {% endif %}
    group by 1, 2, 3, 4
),
transfer_dom as (
    select
        system_book,
        bizday,
        branch_num,
        sum(r_money)            as r_net,
        sum(c_money)            as c_cost,
        count(distinct order_no) as order_count,
        sum(line_count)         as line_count
    from transfer_lines
    group by 1, 2, 3
),
wholesale_lines as (
    -- 明细行数按客户分组：行级行数在 (账套,日,门店,客户) 上才是可加的（见头注「client_fid」）。
    select system_book, bizday, branch_num, client_fid, count(*) as line_count
    from {{ ref('stg_lemeng_wholesale_out') }}
    {% if is_incremental() %}
    where bizday >= {{ cutoff_or_backfill(10) }}
    {{ backfill_to() }}
    {% endif %}
    group by 1, 2, 3, 4
),
wholesale_dom as (
    -- per_order 去单头冗余（v2 两列为随行冗余）；先聚店日，退货侧另聚后相减（防 per_order join 放大）。
    -- line_count = **明细行数**（行级直数，不来自 per_order——per_order 后数的是单数）
    select
        o.system_book,
        o.bizday,
        o.branch_num,
        o.client_fid,
        sum(o.total_money)::numeric(20,2) as r_net,
        sum(o.cost_money)::numeric(20,2)  as c_cost,
        count(distinct o.order_no)        as order_count,
        max(l.line_count)                 as line_count
    from (
        select system_book, bizday, branch_num, client_fid, order_no,
               max(total_money) as total_money,
               max(cost_money)  as cost_money
        from {{ ref('stg_lemeng_wholesale_out') }}
        {% if is_incremental() %}
        where bizday >= {{ cutoff_or_backfill(10) }}
        {{ backfill_to() }}
        {% endif %}
        group by 1, 2, 3, 4, 5
    ) o
    join wholesale_lines l
      on o.system_book = l.system_book
     and o.bizday = l.bizday
     and o.branch_num = l.branch_num
     and o.client_fid = l.client_fid
    group by 1, 2, 3, 4
),
return_dom as (
    select
        system_book,
        bizday,
        branch_num,
        client_fid,
        sum(total_money)::numeric(20,2) as r_return,
        sum(cost_money)::numeric(20,2)  as c_return
    from (
        select system_book, bizday, branch_num, client_fid, order_no,
               max(total_money) as total_money,
               max(cost_money)  as cost_money
        from {{ ref('stg_lemeng_wholesale_return') }}
        {% if is_incremental() %}
        where bizday >= {{ cutoff_or_backfill(10) }}
        {{ backfill_to() }}
        {% endif %}
        group by 1, 2, 3, 4, 5
    )
    group by 1, 2, 3, 4
),
-- 战区归属：唯一取法在宏（as-of + 截断），不许在这里再写一份（#3006）。
-- 区间是半开的：每家店每天恰好命中一段 ⇒ 不会按 snapshot 放大。
branch_asof as (
    {{ region_asof_intervals(ref('stg_lemeng_branch')) }}
)
select
    u.system_book,
    {{ subject_org() }} as org,
    u.bizday,
    u.domain,
    u.branch_num,
    u.client_fid,
    coalesce(b.region_id, 0) as region_id,
    (u.r_net - coalesce(d.r_return, 0))::numeric(20,2)  as r_net,
    (u.c_cost - coalesce(d.c_return, 0))::numeric(20,2) as c_cost,
    (u.r_net - coalesce(d.r_return, 0) - u.c_cost + coalesce(d.c_return, 0))::numeric(20,2) as g_gross,
    u.order_count,
    u.line_count::bigint as line_count,
    -- 非空代理键（#1610）：client_fid 在 transfer 域恒 NULL，而 delete+insert 的 `=` 不匹配 NULL。
    -- 把所有键 coalesce 成一个 md5，unique_key 只指它 ⇒ 增量删除对 transfer/wholesale 都成立。
    -- ⚠️ 首次切增量必须 --full-refresh（给存量行补这一列），之后才是增量。
    -- 🔴 2026-11-08（战区变更事故）：**region_id 不进代理键**。它是 dim_branch 的**派生属性**
    --   （跟着维表变），一旦进键，战区一改就生成新 key、delete+insert 删不掉旧行 ⇒ mart 里
    --   新旧战区各存一份（实测：64188 七家店 2026-11-08 由 25411 → 25476，mart 出现重复）。
    --   业务键 = (system_book, bizday, domain, branch_num, client_fid)，region 由这行**营业日当时**
    --   的维表推出（as-of），改了就原地更新（delete+insert 命中同一 key）。
    --   ⚠️ 下游 `fct_outbound_region` 把战区桶**放进了自己的键** ⇒ 历史归属一变，它的旧行删不掉。
    --     所以历史重述之后必须对它整表重建（`data.mart_restate` 的 refresh 步骤）。
    md5(concat_ws('|',
        u.system_book,
        u.bizday::text,
        u.domain,
        u.branch_num::text,
        coalesce(u.client_fid, '~NULL~')
    )) as outbound_key
from (
    -- transfer 域没有客户对象（它的对象是门店）⇒ client_fid 恒 NULL。
    select system_book, bizday, branch_num, cast(null as varchar) as client_fid,
           'transfer' as domain, r_net, c_cost, order_count, line_count
    from transfer_dom
    union all
    select system_book, bizday, branch_num, client_fid, 'wholesale' as domain,
           coalesce(w.r_net, 0), coalesce(w.c_cost, 0), coalesce(w.order_count, 0), coalesce(w.line_count, 0)
    from (
        select system_book, bizday, branch_num, client_fid, r_net, c_cost, order_count, line_count
        from wholesale_dom
    ) w
) u
left join return_dom d
       on u.domain = 'wholesale'
      and u.system_book = d.system_book
      and u.bizday = d.bizday
      and u.branch_num = d.branch_num
left join branch_asof b
       on u.system_book = b.system_book
      and u.branch_num = b.branch_num
      and u.bizday >= b.valid_from
      and (b.valid_to is null or u.bizday < b.valid_to)
