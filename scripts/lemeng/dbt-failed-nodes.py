#!/usr/bin/env python3
"""dbt-failed-nodes.py — 从 dbt 的 run_results.json 里取出**非成功**节点名，供节点级重试。

用法：  python3 dbt-failed-nodes.py <run_results.json> [<本轮传给 dbt 的 --select 字符串>]
输出：  空格分隔的节点名（dbt `--select` 可直接吃）；无失败节点则输出空行。

为什么需要它（2026-11-07 真机实证，issue #1621）：
  物化读的是**活湖**（采集每 10 分钟重写「当前小时 + 上一小时」）⇒ DuckDB 的 ETag 校验
  会在读取途中发现文件换版而**整节点 ERROR**。实测单轮 107/108 通过、1 条随机落点失败。
  job 级重跑要重跑整轮 8 分钟；**节点级重试**只重跑那 1 条，几秒收敛。

⚠️ 只对 `status` 属于失败类（error / fail / runtime error）的节点出声；`success` /
  `pass` / `warn` / `skipped` 一律不选——`warn` 是 test 的软失败，重跑没有意义。
⚠️ 节点名取 `unique_id` 的最后一段（dbt 的 `--select` 认这个名字）。

第二个参数 = **本轮自己的 `--select` 原样字符串**（#3229）：dbt 的 target 目录是 executor 的共享卷，
并发 job 共用同一份 run_results.json、谁后收尾谁覆盖 ⇒ 读到的可能是**别的 job** 的失败清单。
给了这个参数时，只有 `args.select` 与它**按空白拆词后逐项相等**才取名单，否则输出空（调用方当作「解析不出」）。
  ⚠️ 必须按词比，不能比 `[字符串]`：dbt 会把一个 `--select "a b"` 拆成 `["a", "b"]` 两个元素
    （2026-12-16 真机 /app/dbt-target/run_results.json 实测：outbound 车道 →
    `['fct_hq_outbound', 'fct_outbound_region']`）。整串比会让多节点车道恒判「别人的」⇒ 节点级重试静默失效。
  · 没给这个参数 ⇒ 不判归属（旧行为）；
  · `args.select` 缺失 / 不是字符串列表 ⇒ 不判归属（形状变了别把节点级重试静默关掉）。
"""
import json
import sys

_OK = {"success", "pass", "warn", "skipped"}


def owned_by_this_run(data, own_select):
    """run_results.json 是不是本轮这份。见模块头注的三个不判情形（都返回 True）。"""
    if own_select is None:
        return True
    args = data.get("args")
    sel = args.get("select") if isinstance(args, dict) else None
    if not isinstance(sel, list) or not all(isinstance(x, str) for x in sel):
        return True
    return sel == own_select.split()


def main() -> int:
    if len(sys.argv) < 2:
        print("", end="")
        return 0
    own_select = sys.argv[2] if len(sys.argv) >= 3 and sys.argv[2] else None
    try:
        with open(sys.argv[1], encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError):
        # 读不到/格式坏 ⇒ 空结果（调用方据此停止重试，而不是拿垃圾去 --select）
        print("", end="")
        return 0
    if not isinstance(data, dict) or not owned_by_this_run(data, own_select):
        # 不是本轮这份（共享 target 被并发 job 覆盖）⇒ 空结果：别人的失败节点不归本 job 重试
        print("", end="")
        return 0
    names = []
    for res in data.get("results") or []:
        if (res.get("status") or "").lower() in _OK:
            continue
        uid = res.get("unique_id") or ""
        if not uid:
            continue
        name = uid.split(".")[-1]
        # 只认标识符形状，防止把异常值拼进 --select（fail-closed）
        if name and all(c.isalnum() or c == "_" for c in name):
            names.append(name)
    print(" ".join(dict.fromkeys(names)), end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
