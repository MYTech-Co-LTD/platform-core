#!/usr/bin/env python3
# 2026-12-04（#3118）：本文件由 self-update.py 按 main 的 data-plane.lock 自动投递到宿主；不要再人工 curl 覆盖。
"""askdata 撞墙判据：读**本机会话库** → 三条结构型规则 → 写 OO 的 askdata_stuck。

⚠️ 为什么不从 OO 读：宿主那份凭据是 **ingestion token（只写）**，打 `_search` 会 401（实测）。
   思考的事实源本来就在本机 sqlite，读它反而更直接，且宿主凭据保持只写（合最小权限）。

只做「判据本身不需要阈值」的三条；需要数值的（超预算/触顶）等真实分布出来再定，不在这里编。
复用 export-transcript.py 的 normalizer 与 decode_event（同一套字段口径，避免两处漂移）。
#963（2026-11-03）：
  · 水位（ASK_ATTR_WM，按 agent 一份）：只判新事件、成功后前进——旧版每轮重扫末 FETCH 行
    并重复上报（实测 855 行仅 19 个 distinct，且 rule_ver 2/3 混版）。
  · #1419：水位是 (created_at, seq) 复合游标，不是全局 seq（seq 按 session 从 0 起，
    全局 seq 会永久跳过之后的新会话）；旧整数水位文件就地迁移。
  · same_tool_retry 加守卫：两次同参调用之间若有 is_error 回包 ⇒ 记 retry_after_error（正确
    的重试行为，不进 stuck；计数照打）。
  · layer_of 基础设施分支补 503 / CASDOOR_UNAVAILABLE（原先落 unknown）。
  · 读 event_zstd（与 #969 同源盲区：大事件只存压缩态）。rule_ver 升 4。
"""
import importlib.util, json, os, sqlite3, sys, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DST = os.environ.get("ASK_STUCK_STREAM", "askdata_stuck")
FETCH = int(os.environ.get("ASK_FETCH", "5000"))
BASE, ORG, AUTH = os.environ["OO_BASE"], os.environ["OO_ORG"], os.environ["OO_AUTH"]


def load_export():
    """载入 export-transcript.py（normalizer / decode_event / 水位格式的唯一 owner）。"""
    spec = importlib.util.spec_from_file_location("askdata_export", os.path.join(HERE, "export-transcript.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_rows(db, norm_parts, decode_event, since=(0, 0)):
    """按复合游标 (created_at, seq) 取新事件（#1419：seq 按 session 从 0 起，不能当全局水位）。"""
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    if since > (0, 0):
        rows = con.execute(
            "select session_id, seq, created_at, event_json, event_zstd from transcript_events "
            "where (created_at > ?) or (created_at = ? and seq > ?) "
            "order by created_at asc, seq asc limit ?",
            (since[0], since[0], since[1], FETCH)).fetchall()
    else:
        rows = con.execute(
            "select session_id, seq, created_at, event_json, event_zstd from transcript_events "
            "order by created_at desc, seq desc limit ?", (FETCH,)).fetchall()[::-1]  # 首跑：末 FETCH 行，回升序
    con.close()
    out = []
    for sid, seq, ts, ej, ez in rows:
        try:
            ev = decode_event(ej, ez)        # #969 同源：event_json 空 ⇒ 解 event_zstd
        except Exception:
            continue                          # 解不出的单条不影响判据面（采集侧已按 #969 钉水位重试）
        if ev is None:
            continue
        out.extend(norm_parts(sid, seq, ts, ev.get("message"), ev.get("type"), ev.get("customType")))
    return out


def detect(rows):
    """按 session 分组、按 seq 排序，滑窗判三条。返回 [(rule, layer, row, evidence)]"""
    bys = {}
    for r in rows:
        bys.setdefault(r.get("session_id") or "", []).append(r)
    hits = []
    for sid, rs in bys.items():
        rs.sort(key=lambda x: (x.get("seq") or 0))
        prev_call = prev_call_seq = None
        prev_res = prev_res_seq = None
        err_since_call = False               # #963：两次同参调用之间是否出现过 is_error 回包
        for r in rs:
            k = r.get("kind")
            if k == "tool_call":
                cur = (r.get("tool_name") or "", r.get("tool_args") or "")
                if prev_call is not None and cur == prev_call:
                    ev = {"a_seq": prev_call_seq, "b_seq": r.get("seq"),
                          "tool": cur[0], "args": cur[1][:200]}
                    if cur[0] == "tool_call":      # 调度器行：解出内层真工具
                        ev.update(inner_of(cur[1]))
                    # ⚠️ 错后原样重试是**正确行为**，不是症状（实测：身份/503 出错后重试即成功）。
                    # 单列 retry_after_error 供计数观察；不进 stuck 流。
                    hits.append(("retry_after_error" if err_since_call else "same_tool_retry",
                                 "指令面", r, ev))
                prev_call, prev_call_seq = cur, r.get("seq")
                err_since_call = False          # 窗口重开：只看「上一次调用 → 这一次」之间
            elif k == "tool_result":
                if r.get("is_error"):
                    err_since_call = True
                cur = (r.get("tool_result") or "", bool(r.get("is_error")))
                # ⚠️ 必须要求 is_error —— 否则「两条相同的**成功**回包」会被误判成同错两次（实测误判）
                if prev_res is not None and cur[0] and cur[1] and cur == prev_res:
                    hits.append(("same_error_twice", "指令面/回包面", r,
                                 {"a_seq": prev_res_seq, "b_seq": r.get("seq"), "text": cur[0][:200]}))
                prev_res, prev_res_seq = cur, r.get("seq")
        trunc_at = None
        for r in rs:
            tr = r.get("tool_result") or ""
            # ⚠️ 只认 `"truncated": true` —— 成功回包里那句 `"truncated":false` 会被裸词匹配误命中（实测误判）
            is_trunc = ('"truncated":true' in tr.replace(" ", "")) or ('"truncated": true' in tr)
            if r.get("kind") == "tool_result" and is_trunc:
                trunc_at = r
            elif r.get("kind") == "tool_call" and trunc_at is not None:
                hits.append(("truncated_then_recall", "指令面", r,
                             {"truncated_seq": trunc_at.get("seq"), "seq": r.get("seq"),
                              "tool": r.get("tool_name")}))
                trunc_at = None
    return hits


def inner_of(args_json):
    """openclaw 的**通用调度器**把真工具放在 `args.id` 里；解出来便于分开统计。"""
    try:
        j = json.loads(args_json or "{}")
    except Exception:
        return {}
    if not isinstance(j, dict):
        return {}
    out = {}
    if isinstance(j.get("id"), str):
        out["inner_tool"] = j["id"]
    if "args" in j:
        out["inner_args"] = json.dumps(j["args"], ensure_ascii=False)[:200]
    return out


def layer_of(rule, evidence_text):
    """归因到层。**先判内层调度**（那不是我们指令面能修的）；落不下层返回 `unknown`，
    **不默认归指令面**——不认识就说不认识，统计里能看见（#749）。"""
    t = evidence_text or ""
    # openclaw 内层调度：通用调度器本体，与它的内部报错
    if '"tool": "tool_call"' in t or '"tool":"tool_call"' in t:
        return "运行面（openclaw 内层调度）"
    if "Tool " in t and " not found" in t:
        return "运行面（openclaw 内层调度）"
    if '"expected"' in t and '"array"' in t:
        return "运行面（openclaw 内层调度）"
    if "requesterSenderId" in t or "无法识别请求者身份" in t:
        return "数据面（身份链路）"
    if "BAD_PARAM" in t or "参数" in t or "invalid" in t.lower():
        return "指令面/回包面"
    if '"truncated":true' in t.replace(" ", ""):
        return "指令面"
    if "warehouse_transient" in t or "502" in t or "503" in t or "CASDOOR_UNAVAILABLE" in t:
        # #963：503（如 CASDOOR_UNAVAILABLE）同属基础设施瞬时态，原先漏判落 unknown。
        return "数据面（基础设施）"
    return "unknown"


def post(stream, batch):
    req = urllib.request.Request(
        "%s/api/%s/%s/_json" % (BASE, ORG, stream),
        data=json.dumps(batch, ensure_ascii=False).encode(),
        headers={"Authorization": "Basic " + AUTH, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.read().decode()
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read().decode()[:500]
        except Exception:
            detail = "<no body>"
        print("POST_FAIL stream=%s n=%d http=%s body=%s" % (stream, len(batch), exc.code, detail))
        sys.exit(1)


RULE_VER = 4      # #963：判据语义变更（retry_after_error 单列、503 归基础设施）⇒ 升版，查询按它过滤


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: attribute.py <openclaw-agent.sqlite>")
    wm_path = os.environ.get("ASK_ATTR_WM", "/var/lib/askdata/attribute.watermark")
    # decode_event / 水位格式复用导出侧实现（同一份 zstd 口径；缺后端=DecodeError，采集侧已按 #969 钉水位）
    export_mod = load_export()
    stored = export_mod.read_watermark(wm_path, sys.argv[1])   # 旧整数水位就地迁移（#1419）
    since = export_mod.WM_EMPTY if stored is None else stored
    rows = read_rows(sys.argv[1], export_mod.norm_parts, export_mod.decode_event, since)
    hits_all = detect(rows)
    # retry_after_error = 正确重试行为：计数可见、**不进 stuck 流**（#963）
    retries = [h for h in hits_all if h[0] == "retry_after_error"]
    hits = [h for h in hits_all if h[0] != "retry_after_error"]

    def advance_wm():
        # 复合游标：取本批**成功解码行**里的最大 (created_at, seq)；解不出的事件不推进水位
        # （下一轮重读，同 #969 / 采集侧口径）。
        cursors = [(r.get("ts"), r.get("seq") or 0) for r in rows
                   if isinstance(r.get("ts"), (int, float))]
        if cursors:
            export_mod.write_watermark(wm_path, max(cursors))

    if not hits:
        advance_wm()
        print("ATTRIBUTE_OK stuck=0 rows=%d retry_after_error=%d" % (len(rows), len(retries)))
        return

    stuck, attributed, by_rule, by_layer = [], [], {}, {}
    for rule, hint, r, ev in hits:
        evs = json.dumps(ev, ensure_ascii=False)
        layer = layer_of(rule, evs)
        base = {"session_id": r.get("session_id"), "seq": r.get("seq"), "ts": r.get("ts"),
                "rule_ver": RULE_VER, "rule": rule, "evidence": evs}
        stuck.append(dict(base, layer_hint=hint))
        attributed.append(dict(base, layer=layer))
        by_rule[rule] = by_rule.get(rule, 0) + 1
        by_layer[layer] = by_layer.get(layer, 0) + 1

    r1 = post(DST, stuck)
    r2 = post(os.environ.get("ASK_ATTR_STREAM", "askdata_stuck_attr"), attributed)
    stats = [{"rule": k, "n": v, "rule_ver": RULE_VER} for k, v in by_rule.items()] + \
            [{"layer": k, "n": v, "rule_ver": RULE_VER} for k, v in by_layer.items()] + \
            [{"metric": "total", "n": len(hits), "rule_ver": RULE_VER},
             {"metric": "sessions", "n": len(set(h[2].get("session_id") for h in hits)), "rule_ver": RULE_VER},
             {"metric": "rows_scanned", "n": len(rows), "rule_ver": RULE_VER},
             {"metric": "retry_after_error", "n": len(retries), "rule_ver": RULE_VER}]
    r3 = post(os.environ.get("ASK_STATS_STREAM", "askdata_stats"), stats)
    advance_wm()      # 三次 post 全成功后前进（失败在上面已 exit 1，水位不动 ⇒ 下轮重试）
    print("ATTRIBUTE_OK stuck=%d retry_after_error=%d rows=%d by_rule=%s by_layer=%s"
          % (len(hits), len(retries), len(rows), json.dumps(by_rule, ensure_ascii=False),
             json.dumps(by_layer, ensure_ascii=False)))
    print("  resp: stuck=%s attr=%s stats=%s" % (r1[:80], r2[:80], r3[:80]))


if __name__ == "__main__":
    main()
