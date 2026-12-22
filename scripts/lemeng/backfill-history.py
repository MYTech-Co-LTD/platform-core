#!/usr/bin/env python3
"""backfill-history.py — 通用历史回填驱动（handbook §1.3 阶段 H；issue #1160）。

## 它驱动什么

对某个数据集的 `${BIZDAY}` 回填变体，**逐日**调 console 的 `POST /api/run`，串行推进，
每天落一条台账并**回读湖侧行数**。默认**从新往旧**走（用户 2026-10-29 裁决），
每天成功才推前一天——准确性优先，不并发。

零售明细不归本脚本：它还要封版 + 删被取代的小时分区，走 `backfill-daily-partitions.py`
（同目录，2026-10-20 起是那条链的既有执行面）。

## 为什么每天要回读湖侧

`run` 的 `rows` 是**父管线最后一条 sink 的行数**，不是这一天的数据量（实测 2026-10-29：
retail day 回填 `rows=4`，而湖侧 16,522 行）。只信 run 状态 = 把「跑完了」当「数据在」。
回读走 pg_duckdb 容器里的 psql（宿主没有 psql 客户端），每次现建 S3 secret、查完即弃。

## 用法（在**数据面机**上跑）

    python3 scripts/lemeng/backfill-history.py --dataset inventory_snapshot \\
        --books 3120,64188 --from 2024-10-01 --to 2026-10-25 --apply

    --direction desc|asc     默认 desc（从新往旧）
    --max-days N             只跑最近 N 天（灰度/试跑用）
    --allow-empty            空日不算失败（源侧确实可能整天零单；默认要求 >0 行）

字面量：`BF_DAY_OK day=… book=… rows=… secs=…` / `BF_DAY_EMPTY …` / `BF_DAY_FAILED … reason=…`
      / `BF_DONE ok=… empty=… failed=…`。退出码 0=全成功；1=有失败；2=参数错。

## 环境

宿主无 python 依赖；`docker` 可用（取 console token 与回读湖都靠它）。\nworker（平台调度器容器）无 docker ⇒ **自动回落**：console env 取进程 env、回读湖直连 `DATA_WAREHOUSE_URL`。
S3 五键同样从 console 容器 env 现取（`LEMENG_ZOS_*`），不落盘、不进 argv。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone

CONSOLE_CT = "openship-platform-core-shanhai-data-lemeng-console-{book}"
PG_CT = "openship-platform-core-shanhai-data-pg_duckdb"
CONSOLE_PORT = {"3120": 18080, "64188": 18081}
RUN_TIMEOUT_S = 3600
LEDGER_DIR = "/tmp/lemeng-backfill"

# dataset → (管线 id 模板, 湖前缀)；管线 id 用 {book} 占位。
# ⚠️ 只列**有 ${BIZDAY} 变体**的数据集；retail 走 backfill-daily-partitions.py。
DATASETS: dict[str, tuple[str, str]] = {
    "inventory_snapshot": ("lemeng.inventory.snapshot.backfill.{book}", "lemeng/inventory_snapshot"),
    "branch_expense": ("lemeng.branch.expense.backfill.{book}", "lemeng/branch_expense"),
    "loss_adjustment": ("lemeng.loss.adjustment.backfill.{book}", "lemeng/loss_adjustment"),
    "request_order": ("lemeng.request.order.backfill.{book}", "lemeng/request_order"),
    "item_purchase": ("lemeng.purchase.analysis.backfill.{book}", "lemeng/item_purchase"),
    "transfer_in": ("lemeng.transfer.in.backfill.{book}", "lemeng/transfer_in"),
    "transfer_out": ("lemeng.transfer.out.backfill.{book}", "lemeng/transfer_out"),
    "wholesale_out": ("lemeng.wholesale.out.backfill.3120", "lemeng/wholesale_out"),
    "client_expense": ("lemeng.client.expense.backfill.{book}", "lemeng/client_expense"),
    "member_summary": ("lemeng.member.summary.backfill.{book}", "lemeng/member_summary"),
    "branch_indicator": ("lemeng.branch_indicator.backfill.{book}", "lemeng/branch_indicator"),
    # 营业收款三件套（2026-11-06 接源）：单日窗，父管线按 whoami 门店清单切块 foreach；
    # 接口硬限：branch_nums ≤100 家/请求、日期跨度 ≤31 天 ⇒ 逐日驱动天然合规。
    "business_collection": ("lemeng.business_collection.backfill.{book}", "lemeng/business_collection"),
    "business_collection_receive": ("lemeng.business_collection_receive.backfill.{book}", "lemeng/business_collection_receive"),
    "business_collection_coupon": ("lemeng.business_collection_coupon.backfill.{book}", "lemeng/business_collection_coupon"),
}


# 回填成功后要立即重述的增量 mart（#3331：64188 11-01~04 出库行后到，10 天增量窗够不到）。
# 值 = dbt 模型名（空格并集传给 materialize.sh backfill 档）；只列增量/滚动 mart；
# table 类下游（fct_contribution 等）由每日 data.dbt_tables 02:30 全量重建自然吸收。
MART_RESTATE_MODELS: dict[str, tuple[str, ...]] = {
    "inventory_snapshot": ("fct_inventory_snapshot",),
    "branch_expense": ("fct_branch_expense",),
    "loss_adjustment": ("fct_loss_adjustment",),
    "request_order": ("fct_request_fulfillment",),
    "item_purchase": ("fct_purchase",),
    "transfer_in": ("fct_request_fulfillment",),
    "transfer_out": ("fct_hq_outbound", "fct_transfer_item", "fct_outbound_region"),
    "wholesale_out": ("fct_hq_outbound", "fct_outbound_region"),
    "client_expense": ("fct_client_expense",),
    "member_summary": ("fct_member_summary",),
    "branch_indicator": ("fct_branch_indicator",),
}


def restate_marts_after_day(dataset: str, book: str, day: str) -> bool:
    """回填一天成功后，把依赖它的增量 mart 也重述同一天（#3331 自动防线）。

    必须走 materialize.sh 的 backfill 档（单日有界 bf_from=day / bf_to=day+1，delete+insert 幂等）；
    不能等 10 天 lookback——回填多为旧日期，增量窗永远够不到。失败重试一次；仍失败则返回 False
    交给调用方把本轮判失败（不静默）。
    """
    models = MART_RESTATE_MODELS.get(dataset)
    if not models:
        return True
    root = os.path.abspath(os.path.join(HERE, "..", ".."))
    script = os.path.join(root, "scripts", "lemeng", "materialize.sh")
    if not os.path.exists(script):
        print(f"BF_MART_RESTATE_FAILED dataset={dataset} book={book} day={day} reason=missing_materialize_sh")
        return False
    nxt = (datetime.strptime(day, "%Y-%m-%d").date() + timedelta(days=1)).isoformat()
    env = os.environ.copy()
    env.update({
        "MATERIALIZE_SCOPE": "backfill",
        "MATERIALIZE_SELECT": " ".join(models),
        "MATERIALIZE_DBT_VARS": json.dumps({"bf_from": day, "bf_to": nxt}),
        "MATERIALIZE_REPO_DIR": root,
        "DATA_PLANE_DOMAINS": env.get("DATA_PLANE_DOMAINS") or "lemeng",
        "MATERIALIZE_MODE": env.get("MATERIALIZE_MODE") or ("host" if _docker_ok() else "container"),
    })
    last = ""
    for attempt in (1, 2):
        try:
            p = subprocess.run(["sh", script], env=env, capture_output=True, text=True, timeout=600, check=False)
            out = f"{p.stdout or ''}\n{p.stderr or ''}"
            ok = p.returncode == 0 and "MATERIALIZE_OK" in out and "MATERIALIZE_FAILED" not in out
            last = out.strip().split("\n")[-1] if out.strip() else f"rc={p.returncode}"
        except Exception as e:  # noqa: BLE001
            ok = False
            last = str(e)[:200]
        if ok:
            print(f"BF_MART_RESTATE_OK dataset={dataset} book={book} day={day} models={' '.join(models)} attempt={attempt}")
            return True
    print(f"BF_MART_RESTATE_FAILED dataset={dataset} book={book} day={day} models={' '.join(models)} tail={last[:240]}")
    return False


def arg(name: str, default: str = "") -> str:
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return default


def _docker_ok() -> bool:
    """有没有 docker 可用。worker 容器里没有 docker（平台调度器形态），宿主上才有。"""
    return shutil.which("docker") is not None


def container_env(book: str) -> dict[str, str]:
    """取 console 的 env：宿主=docker inspect；worker=进程 env（两者键名同源）。

    为什么要有回落（#2742 第③刀）：切片后的 `data.backfill_slice` 跑在平台调度器容器里，
    那里**没有 docker**。worker 的环境里本来就有 `DUCKLE_TOKEN` 与 `LEMENG_ZOS_*`（与 console
    同一份），所以直接用进程 env 即可，不需要再引新密钥。
    """
    if not _docker_ok():
        return {k: v for k, v in os.environ.items()}
    out = subprocess.run(
        ["docker", "inspect", CONSOLE_CT.format(book=book), "--format",
         "{{range .Config.Env}}{{println .}}{{end}}"],
        capture_output=True, text=True, check=False,
    ).stdout
    env: dict[str, str] = {}
    for line in out.splitlines():
        k, sep, v = line.partition("=")
        if sep:
            env[k] = v
    return env or {k: v for k, v in os.environ.items()}


def console_base(book: str) -> str:
    """console 基址：默认宿主回环（端口已发布到 127.0.0.1）；worker 里 127.0.0.1 是自己 ⇒ 必须可覆盖。

    覆盖键与 `recon-monthly.mjs` 同源（`CONSOLE_<book>_URL`），免得同一件事两套命名。
    """
    env = os.environ.get(f"CONSOLE_{book}_URL", "").strip()
    if env:
        return env.rstrip("/")
    # 宿主：端口已发布到回环；worker：127.0.0.1 是自己 ⇒ 走 compose 服务名（与 recon-monthly.mjs 同源）。
    if _docker_ok():
        return f"http://127.0.0.1:{CONSOLE_PORT[book]}"
    return f"http://lemeng-console-{book}:{CONSOLE_PORT[book]}"


def api(book: str, method: str, path: str, body: dict | None = None) -> dict:
    tok = container_env(book).get("DUCKLE_TOKEN", "")
    if not tok:
        raise SystemExit(f"ENV_FAILED: console-{book} 没有 DUCKLE_TOKEN")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"{console_base(book)}{path}", data=data, method=method,
        headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=180) as r:
        raw = r.read()
    return json.loads(raw) if raw else {}


def wait_run(book: str, pipeline: str, since_iso: str) -> tuple[str, float]:
    t0 = time.time()
    while time.time() - t0 < RUN_TIMEOUT_S:
        time.sleep(5)
        try:
            runs = api(book, "GET", "/api/runs?limit=200").get("runs", [])
        except Exception:  # noqa: BLE001 —— 取不到就继续等，超时算失败
            continue
        for r in runs:
            if r.get("id") != pipeline or (r.get("at") or "") < since_iso:
                continue
            st = r.get("status")
            if st in ("ok", "error", "failed", "finished"):
                return st, time.time() - t0
    return "timeout", time.time() - t0


def lake_rows(book: str, prefix: str, bizday: str) -> int:
    """回读湖侧该日行数（-1 = 读不了/分区不存在）。SQL 走 stdin，凭据不进 argv。"""
    env = container_env(book)
    bucket = env.get("LEMENG_ZOS_BUCKET") or env.get("ZOS_BUCKET") or ""
    if not bucket:
        return -1
    direct = os.environ.get("DATA_WAREHOUSE_URL", "")
    pg = "" if direct else subprocess.run(
        ["docker", "inspect", PG_CT, "--format", "{{range .Config.Env}}{{println .}}{{end}}"],
        capture_output=True, text=True, check=False,
    ).stdout
    pgenv: dict[str, str] = {}
    for line in pg.splitlines():
        k, sep, v = line.partition("=")
        if sep:
            pgenv[k] = v
    glob = f"s3://{bucket}/{prefix}/system_book={book}/bizday={bizday}/**/*.parquet"
    # ⚠️ 不建密钥（2026-11-26，#2883）：原实现每回读一次就 `duckdb.create_simple_secret(...)`，
    # 而该函数**只追加不替换** ⇒ pg_duckdb 里堆到 22,817 个重复 secret，每次读湖都要线性扫它们
    # （受控实测：20k 个时 31 个文件的 count 从 0.27s 慢到 4.13s；生产实测同批文件 5.69s → 0.66s）。
    # pg_duckdb 的 S3 凭据是 **catalog 级**（建库时 provision、跨重启存活），读湖直接用即可；
    # 同族先例：/opt/lemeng-backfill.sh 的「免凭据通道」也不建 secret。
    sql = f"select * from duckdb.query($$select count(*) n from read_parquet('{glob}')$$);\n"
    if direct:
        # worker 形态（#2742）：直连仓库；凭据走 PGPASSWORD 环境变量，不进 argv（#2423 同款纪律）。
        u = direct.split("://", 1)[-1]
        cred, _, hostpart = u.partition("@")
        user, _, pwd = cred.partition(":")
        hostport, _, dbname = hostpart.partition("/")
        host, _, port = hostport.partition(":")
        cmd = ["psql", "-h", host, "-U", user, "-d", dbname or "warehouse", "-tA", "-f", "-"]
        if port:
            cmd[3:3] = ["-p", port]
        p = subprocess.run(
            cmd, input=sql, capture_output=True, text=True, check=False,
            env={**os.environ, "PGPASSWORD": pwd},
        )
    else:
        p = subprocess.run(
            ["docker", "exec", "-i", "-e", "PGPASSWORD=" + pgenv.get("PGDUCK_PASSWORD", ""),
             PG_CT, "psql", "-U", pgenv.get("PGDUCK_USER", "postgres"),
             "-d", pgenv.get("PGDUCK_DB", "postgres"), "-tA", "-f", "-"],
            input=sql, capture_output=True, text=True, check=False,
        )
    for line in p.stdout.splitlines():
        line = line.strip()
        if line.isdigit():
            return int(line)
    return -1


def cst_hour() -> int:
    return int((datetime.now(timezone.utc) + timedelta(hours=8)).strftime("%H"))


def _cst_minutes() -> int:
    now = datetime.now(timezone.utc) + timedelta(hours=8)
    return now.hour * 60 + now.minute


def in_yield_span(spec: str) -> bool:
    """spec 形如 `3-6`（整点）或 `3-5.5` / `03:00-05:30`（精确到分钟）。空串 ⇒ 不让路。"""
    if not spec:
        return False
    try:
        a_raw, b_raw = (x.strip() for x in spec.split("-", 1))
    except ValueError:
        return False

    def to_min(x: str) -> int:
        if ":" in x:
            h, m = x.split(":", 1)
            return int(h) * 60 + int(m)
        return int(float(x) * 60)

    try:
        a, b = to_min(a_raw), to_min(b_raw)
    except Exception:  # noqa: BLE001
        return False
    cur = _cst_minutes()
    return a <= cur < b


def main() -> int:
    ds = arg("--dataset")
    if ds not in DATASETS:
        print(f"ARGS_FAILED: --dataset 只认 {sorted(DATASETS)}", file=sys.stderr)
        return 2
    books = [b for b in arg("--books", "3120").split(",") if b]
    frm, to = arg("--from"), arg("--to")
    if not (len(frm) == 10 and len(to) == 10):
        print("ARGS_FAILED: 需要 --from / --to（YYYY-MM-DD，to 为排他上界）", file=sys.stderr)
        return 2
    apply_ = "--apply" in sys.argv
    skip_existing = "--skip-existing" in sys.argv
    continue_on_fail = "--continue-on-fail" in sys.argv
    fail_log = arg("--fail-log", "")   # 失败清单落盘（JSONL），供次日补
    until_cst = arg("--until-cst", "")          # 例 9 → CST 09 点后不再起新的一天
    yield_cst = arg("--yield-cst", "")          # 例 3-6 → CST 03..05 点让路（日常采集优先）

    allow_empty = "--allow-empty" in sys.argv
    direction = arg("--direction", "desc")
    max_days = int(arg("--max-days", "0") or 0)
    tpl, prefix = DATASETS[ds]

    d0 = datetime.strptime(frm, "%Y-%m-%d").date()
    d1 = datetime.strptime(to, "%Y-%m-%d").date()
    if d0 >= d1:
        print("ARGS_FAILED: --from 必须早于 --to", file=sys.stderr)
        return 2
    today = datetime.now().date()
    days: list[date] = []
    cur = d1 - timedelta(days=1)
    while cur >= d0:
        if cur < today:  # 只碰已闭窗
            days.append(cur)
        cur -= timedelta(days=1)
    if direction == "asc":
        days.reverse()
    if max_days > 0:
        days = days[:max_days]

    os.makedirs(LEDGER_DIR, exist_ok=True)
    ok = empty = failed = restate_failed = 0
    for b in books:
        pipeline = tpl.format(book=b)
        ledger = open(f"{LEDGER_DIR}/{ds}-{b}.jsonl", "a")
        for d in days:
            day = d.isoformat()
            if not apply_:
                print(f"BF_PLAN day={day} book={b} pipeline={pipeline}")
                continue
            # 夜间窗口：到点不再起新的一天；让路时段睡过去（日常采集/物化优先）
            if until_cst and cst_hour() >= int(until_cst):
                print(f"BF_WINDOW_CLOSED cst={cst_hour()} 余下 {days.index(d)} 天留待下一夜")
                break
            while in_yield_span(yield_cst):
                time.sleep(60)
            if skip_existing and lake_rows(b, prefix, day) > 0:
                print(f"BF_SKIP_EXISTING day={day} book={b}")
                continue
            since = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
            try:
                api(b, "POST", "/api/run", {"file": f"pipelines/{pipeline}.json", "params": {"BIZDAY": day}})
            except Exception as e:  # noqa: BLE001
                print(f"BF_DAY_FAILED day={day} book={b} reason=submit:{e}")
                failed += 1
                break
            st, secs = wait_run(b, pipeline, since)
            rows = lake_rows(b, prefix, day) if st == "ok" else -1
            rec = {"day": day, "book": b, "pipeline": pipeline, "status": st,
                   "secs": round(secs, 1), "rows": rows}
            ledger.write(json.dumps(rec, ensure_ascii=False) + "\n")
            ledger.flush()
            if st != "ok":
                print(f"BF_DAY_FAILED day={day} book={b} reason=run:{st} secs={secs:.0f}")
                failed += 1
                if fail_log:
                    with open(fail_log, "a") as fh:
                        fh.write(json.dumps({"dataset": ds, "book": b, "day": day,
                                             "status": st, "secs": round(secs, 1)},
                                            ensure_ascii=False) + "\n")
                if continue_on_fail:
                    continue          # 夜间长队列：跳过错日，失败清单留档待补
                break  # 默认仍「准确性优先」：一天失败就停，不带病往前
            if rows <= 0 and not allow_empty:
                print(f"BF_DAY_EMPTY day={day} book={b} rows={rows} secs={secs:.0f}"
                      "（源侧可能真零单：核过后用 --allow-empty 重跑该段）")
                empty += 1
                break
            print(f"BF_DAY_OK day={day} book={b} rows={rows} secs={secs:.0f}")
            ok += 1
            # #3331：旧日期回填后立即重述映射的增量 mart（避免 10 天 lookback 漏掉、审计连红）
            if not restate_marts_after_day(ds, b, day):
                restate_failed += 1
    print(f"BF_DONE ok={ok} empty={empty} failed={failed}")
    if restate_failed:
        print(f"BF_MART_RESTATE_SUMMARY failed={restate_failed}")
    return 0 if failed == 0 and empty == 0 and restate_failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
