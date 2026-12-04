# 目标看板 P1a 真机验收（2026-12-04）

> 设计：`2026-12-04-goal-dashboard-parity-phase1-design.md`
> 计划：`2026-12-04-goal-dashboard-p1a.md`
> 代码：#3069（P1a）+ #3070 / #3079 / #3081 / #3085 / #3087（真机修复）
> 生产：`platform-core-shanhai`（app）`dep_x`、`platform-core-shanhai-data`（data）`dep_huNETzCdX_YgAFjs`
> 验收时间：2026-12-04（北京时间）

## 1. 交付物

- 表单 `goal-monthly-store` v3（level / region_l1 / region_name / 4 个目标字段）已发布；
- legacy 目标回填 **1850 条**：store 1723 / region_l2 91 / war_zone 28 / total 8；21 条品类级目标进 unmapped，不硬塞；
- forms 湖本轮导出 2248 条（历史 398 + 新增 1850），`stg_goal_breakdown_values` 覆盖 2024-11 ~ 2026-12；
- `mart_goal_outbound`：自有配送（3120）+ 批发客户为战区门店（64188 体系内），as-of 战区；
- `mart_goal_breakdown`：4 指标 × 4 层级，level 用 `case when` 钉级防双计；实际值按考核战区过滤；
- 30 条 L1（`total_*` / `store_*`：4 实际 + 4 目标 + 4 完成率 + 配销比/出库毛利率/时间进度），`sync --check` 无漂移。

## 2. dbt 真机

```
dbt goals: PASS=12 WARN=0 ERROR=0
assert_mart_goal_outbound_grain_unique          PASS
audit_mart_goal_outbound_conservation           PASS
assert_mart_goal_breakdown_grain_unique         PASS
audit_mart_goal_breakdown_conservation          PASS
```

`mart_goal_breakdown` 2026-11：store 252 / region_l2 33 / war_zone 12 / total 1。

## 3. 四指标对账（2026-11 整月，考核战区）

| 指标 | legacy | 平台 P1a | 差异 | 原因 |
|---|---:|---:|---:|---|
| sale | 15,023,888.81 | 15,026,808.87 | +2,920.06 | 平台净额口径（`net_sales`）vs legacy `total_sale` 原始销售 |
| delivery | 7,834,182.66 | 7,835,327.92 | +1,145.26 | 来源口径：`fct_branch_indicator.transfer_money` vs legacy `report_daily_delivery.out_money` |
| outbound_amt | 7,834,182.66 | 7,835,327.92 | +1,145.26 | 同上（出库金额 = 门店配送实际） |
| outbound_profit | 752,861.10 | 752,924.26 | +63.16 | legacy 品类过滤（水果/标品耗材）；平台出库事实暂无品类列 |

2026-12 MTD（截至最后一次物化）：

- sale 1,373,197.28
- delivery / outbound_amt 1,092,297.90
- outbound_profit 113,654.44（与 legacy 12-01..03 MTD 逐分一致）

## 4. 已知问题（不掩盖）

1. ~~forms 日导出未恢复~~ **（2026-12-04 订正：不成立）**。实测：`platform.api_key` 里
   `svc-forms-collector` 的 `oa-goals-forms-collector-2026-11-23` PAT **未被删**（被 revoke 的是同名
   重复行）；`forms-console` 卷内 `connections/forms.json`（管线的**唯一**凭据消费方，
   `src.connectionRef=forms`）11-23 已写入该活 token，curl export 端点 200；排班
   `forms.submission.l0` 昨晚 00:20 CST `ok`（rows=0 是键集增量无新提交，非失败），12-03 手动跑
   239 行成功。服务 env `FORMS_TOKEN` 无代码消费，不必补写；当时「PAT 已删/连接 401」的记录有误，
   未造成生产影响（管线期间一直 ok）。
2. **战区归属已按裁决改为计划侧**（2026-12-04）：实际值按目标行战区归集，缺失用期末 as-of 兜底；不再按事实逐日 as-of。上表 1,145.26 仍存在，但归因是来源口径差异，不是战区归属。
3. **outbound_profit 品类过滤未复刻**：legacy 只计水果/标品耗材，平台出库事实没有品类列（`fct_hq_outbound` 无 category）。63.16 属此；P2 接 item-level 出库时补。
4. **legacy total 目标与门店目标之和不等**：2026-11 total target_sale 18,915,419 vs store 合计 19,215,419（legacy 原始数据如此）；平台按 total 行呈现，不重算。
5. **forms 湖导出页大小**：服务端单次上限 2000，本轮用 `after_id=0/1500` 两页手工导出；若日增量 >2000，现有管线会因 `ctl.die` 拒绝写湖，需要分页或调调度。

## 5. P1b 入口

- 用 `total_*` / `store_*` 指标组合 6 KPI + 品牌表 + 战区门店表；
- 新模板 `goal_dashboard_p1`，旧 `goal_achievement*` 报表在 P1b 验收后停用；
- 22 次查询/页先量 p95，超 3s 先做批量查询端点。

---

## 6. P1b 看板（2026-12-04）

报表（`renderer=platform`，均已发布）：

| 期 | 标题 | id | 版本 |
|---|---|---|---|
| 2026-11 | 目标看板 · 2026-11 | `a997cd98-fd98-4f48-a31e-fefacf4fb099` | v2 |
| 2026-12 | 目标看板 · 2026-12 | `c828e2f2-04d8-400f-bba3-29abe90c4d45` | v2 |

面板：6 KPI + 品牌×指标（7 列，dims `system_book`）+ 战区门店（8 列，dims
`system_book, region_l1, region_name, branch_num`）。

2026-12 KPI（`authorize` 的 total 计划直跑 mart）：

| KPI | 值 |
|---|---:|
| 销售达成率 | 5.44% |
| 配送达成率 | 6.92% |
| 出库金额达成率 | 6.15% |
| 出库毛利达成率 | 6.16% |
| 配销比 | 72.83% |
| 出库毛利率 | 10.41% |

表核对：

- 品牌表：2 行（3120 / 64188），无 `__ALL__`；
- 战区门店表：**239 行**（= store 目标 239，含 system_book 区分两账套同店号）；
- 无目标的门店行比率为 NULL（显示「—」），不伪造 0。

真机过程中修掉的 5 个缺陷（均已合入 main）：目标指标 id 命名空间、sale 目标列名、
mart 缺 org 主体列、历史 store 缺 system_book 导致同店两份、比率分组产生 `__ALL__` 空组、
战区表缺 system_book 维度。

## 7. 调度切换与旧报表退役（2026-12-04，#3116/#3117）

- 调度 `goal.period_report` 改用 `--apply --template goal_dashboard_p1`：新期自动产出
  「目标看板 · <period>」并回填 `goals.goal_period.report_id`（合并即部署 v656 后真机跑过，
  存量期幂等跳过、链接正确）。
- 旧 `goal_achievement` 期实例 3 张已停用：只撤 `published_version_id`（版本行全保留，
  republish 即可恢复），不删行。
- 回滚路径：调度参数改回 `--template goal_achievement`；或对旧报表 id 重新 publish。
