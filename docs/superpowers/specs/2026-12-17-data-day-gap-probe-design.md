# 日更源逐日缺口巡检设计（zero_row_check 扩展）

> 日期：2026-12-17　状态：已批准（issue #3299）
> 上游：`scripts/lemeng/check-zero-row-days.py`（#2590）；本次事故 #3280 / #3281。

## 1. 问题（生产实测）

2026-12-10 山海 3120 账套的 `lemeng/transfer_out` **整天分区缺失**（64188 正常）：当天所有
`MO3120...` 配送调出单在取价面 `data.dim_settlement_order_line` 0 行，门店提报时关联不到
（`MO3120992612100120`）。根因：12-11 全天 15 次 `lemeng.transfer.out.l0.3120` 调度都在
`merge` 阶段报 `Malformed JSON ... Input: "YH3120192612090001"` 失败（管线页间 schema 推断分叉，
#3280 于 12-17 修复）。

**巡检为何没发现**：`check-zero-row-days.py` 原判据只报「最近 span 天窗口里**有分区的天全部** 0 行」。
12-10 是**单日**缺分区、相邻天有数据 ⇒ `ZERO_ROW_OK` 一直绿；且整窗全缺分区（zeros 为空）也不报。
资产新鲜度（`owners.lemeng.json` 最新文件 36h）与发布面探活（`max(order_bizday)`）同理只看最新。

## 2. 设计

改 `scripts/lemeng/check-zero-row-days.py`（已挂在平台调度 `data.zero_row_check`，每日 CST 10:30）：

- 纯函数 `dense_day_gaps(recent, rows, base_days_with_data, base_total)`：
  - **只对密集日更源**（基线 30 天 ≥90% 天有数据）启用；稀疏源维持原「整窗 0 行」判据，避免噪声。
  - 成熟窗口 = `recent[:-1]`（最后一天 = 今天−1 即 T-1；当晚 23:35 才采，不算缺口）。
  - 窗口内任一营业日 **行数 ≤ 0**（`-1` 分区缺失 / `0` 行）⇒ 缺口日期列表。
- 原「整窗 0 行」先判并 `continue`（避免同源双报）；否则有缺口 ⇒ `bad += 1`，打印
  `DAY_GAP dataset=… book=… gap_days=…:missing|zero …`，并投 `data_plane_probes`
  （`probe: zero-row`, `check: day_gap:<dataset>:<book>`, `verdict: ERR`, `mode: advisory` → 桥→企微）。
- `--self-test` 纯函数自测（不联网）；`scripts/lemeng/check-zero-row-days.test.ts` 以 vitest 钉住。
- 不新增调度/表/凭据；不改 exit code 契约（0 正常 / 1 判红 / 2 依赖不可用）。

## 3. 验收

- 单测：`--self-test` 覆盖缺分区、0 行、T-1 缺不报、稀疏基线不报、全正常不报。
- 部署后手动触发 `data.zero_row_check`：34 个（数据集×账套）无假报；构造/历史单日缺口能红。
- 12-10 的 3120 transfer_out 已由回填补齐（backfill rows=1875）并重跑 `data.publish_dims`。
