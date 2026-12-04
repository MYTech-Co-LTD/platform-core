#!/usr/bin/env python3
"""askdata 宿主脚本的自更新（#3118）：按 main 当前提交的 data-plane.lock 对齐本机副本。

为什么要它：导出脚本是**宿主脚本**（不随应用镜像走），此前靠人工 curl 落到应用机
`/var/lib/askdata/`——仓里改了脚本、机器上还是旧版，而且没有任何判据能发现
（2026-12-04 事故同族：openclaw 搬家后 job 仍读冻结卷，job 却一直绿）。

做法（每轮导出前，见 sync-and-run.sh 开头）：
  1. `git ls-remote` 解析 main 的**完整 SHA**——不用分支名取文件（分支名会漂移）；
  2. 取该 SHA 的 `deploy/data-plane.lock`，校验首行自校验（`sha256-of-rest`）；
  3. 只管白名单落地路径：`/var/lib/askdata/*` 与 `/opt/lemeng-emit-probe.py`。
     本机 sha256 相同 ⇒ 跳过；不同 ⇒ 下到**同目录临时文件**、校验、chmod、**rename 覆盖**
     （rename 换 inode：正在运行的 sh/python 不受影响；就地覆写会撕裂正在执行的脚本）；
  4. 任一步失败 ⇒ 投 `askdata_scripts_stale` ERR 探针 + 退出 1。调用方**照常导出**
     （数据流不断），但「脚本落后」是可见的，不再静默。

信任模型与 lemeng-sync.sh 相同：锁与文件同源取自仓库；锁的 sha256 防的是截断/损坏，
不防仓库本身被攻破。

用法：python3 self-update.py --dir /var/lib/askdata [--proxy http://… | --no-self-update]
退出码：0 = 已是最新 / 已更新；1 = 失败（探针已投）；2 = 用法错。
"""
import argparse
import collections
import hashlib
import os
import re
import subprocess
import sys
import tempfile
import urllib.request

CHECK = "askdata_scripts_stale"
ASK_DIR = "/var/lib/askdata"
PROBE_PATH = "/opt/lemeng-emit-probe.py"
REPO_URL = "https://github.com/MYTech-Co-LTD/platform-core.git"
RAW_BASE = "https://raw.githubusercontent.com/MYTech-Co-LTD/platform-core"
LOCK_PATH = "deploy/data-plane.lock"
LOCK_HEADER_KEY = "sha256-of-rest"
# 智能代理缺省值与 lemeng-sync.sh 同源（公网 EIP；内网 10.0.0.8:4878 被云安全组拦）
DEFAULT_PROXY = os.environ.get("SYNC_PROXY", "http://113.250.177.229:4878")

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")


class LockError(Exception):
    """锁/清单不合法，或 main 解析不出来。调用方按「自更新失败」处理（不猜）。"""


Entry = collections.namedtuple("Entry", "sha repo_path landing mode")
Report = collections.namedtuple("Report", "revision updated skipped failed")


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def verify_lock(data):
    """校验 lock 首行自校验，返回自校验值。算法与 scripts/lemeng/data-plane-lock.mjs 逐字节同形：
    `rest = 首个换行之后的全部字节`，`sha256(rest) == 首行第二个 token`。"""
    idx = data.find(b"\n")
    if idx == -1:
        raise LockError("lock 没有首行（空文件 / 被截断）")
    header = data[:idx].decode("utf-8", "replace").strip().split()
    if len(header) != 2 or header[0] != LOCK_HEADER_KEY:
        raise LockError(f"lock 首行须为 `{LOCK_HEADER_KEY} <sha256>`，实得 {header!r}")
    if _sha256(data[idx + 1:]) != header[1]:
        raise LockError("lock 首行自校验对不上（截断 / 损坏）")
    return header[1]


def parse_lock(data):
    """解析 lock 正文为条目列表（顺带做首行自校验）。列数不是 4 即失败。"""
    verify_lock(data)
    entries = []
    for raw in data.split(b"\n")[1:]:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) != 4:
            raise LockError(f"lock 行列数不是 4：{line[:120]!r}")
        sha, repo_path, landing, mode = parts
        if not _SHA256_RE.match(sha):
            raise LockError(f"lock 行的 sha256 不是 64 位十六进制：{sha[:16]}…")
        entries.append(Entry(sha, repo_path, landing, mode))
    return entries


def dest_name(landing):
    """落地路径 → `/var/lib/askdata/` 下的文件名；不归本工具管 ⇒ False。"""
    prefix = ASK_DIR + "/"
    if not landing.startswith(prefix):
        return False
    name = landing[len(prefix):]
    # 只允许目录下的**纯文件名**：`..` / 子目录 / 空名都可能是路径穿越，一律拒绝。
    if not name or "/" in name or name in (".", ".."):
        raise LockError(f"落地路径不安全：{landing}")
    return name


def select(entries):
    """挑出归本工具管的条目（保持 lock 原序；探针优先由调用方排序）。"""
    return [e for e in entries if e.landing == PROBE_PATH or dest_name(e.landing) is not False]


def sha256_file(path):
    """文件的 sha256；不存在/读不了 ⇒ None。"""
    try:
        with open(path, "rb") as f:
            h = hashlib.sha256()
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
            return h.hexdigest()
    except OSError:
        return None


def install(dest, data, mode):
    """原子安装：同目录临时文件 → chmod → rename。

    ⚠️ 必须是 rename 而不是就地覆写：sh / python 是**边读边执行**的，`curl -o 同一路径`、
    `cp` 这类就地覆写会撕裂正在执行的脚本（读到错位的字节流）。
    """
    directory = os.path.dirname(dest) or "."
    fd, tmp = tempfile.mkstemp(prefix=f".{os.path.basename(dest)}.tmp-", dir=directory)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.chmod(tmp, int(mode, 8))
        os.replace(tmp, dest)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def resolve_main_sha(output):
    """从 `git ls-remote <repo> refs/heads/main` 的输出里取 main 的完整 40 位 SHA。"""
    for line in output.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1] == "refs/heads/main":
            sha = parts[0]
            if not _GIT_SHA_RE.match(sha):
                raise LockError(f"main 不是完整 40 位 SHA：{sha[:12]}…")
            return sha
    raise LockError("ls-remote 输出里没有 refs/heads/main")


def run_ls_remote(repo_url, proxy):
    cmd = ["git", "-c", f"http.proxy={proxy}", "ls-remote", repo_url, "refs/heads/main"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise LockError(f"git ls-remote 跑不起来：{type(e).__name__}: {e}") from e
    if r.returncode != 0:
        raise LockError(f"git ls-remote 失败：{(r.stderr or '').strip()[:160]}")
    return resolve_main_sha(r.stdout)


def http_get(url, proxy, timeout=30):
    """经代理 GET，返回响应字节。只认 2xx（urllib 对 4xx/5xx 自带抛 HTTPError）。"""
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    req = urllib.request.Request(url, headers={"User-Agent": "askdata-self-update"})
    with opener.open(req, timeout=timeout) as resp:
        return resp.read()


def sync(ask_dir, probe_path, *, fetch, ls_remote, repo_url=REPO_URL, proxy=DEFAULT_PROXY):
    """把 `ask_dir` 与 `probe_path` 对齐到 main 当前提交的 lock。

    `fetch(url, proxy) -> bytes` 与 `ls_remote(repo_url, proxy) -> sha` 可注入（测试用）。
    单个条目失败不中断其它条目；锁本身不合法则直接抛（一个字节都不取）。
    """
    revision = ls_remote(repo_url, proxy)
    lock = fetch(f"{RAW_BASE}/{revision}/{LOCK_PATH}", proxy)
    verify_lock(lock)
    # 探针优先：后面的失败要用它来报。sorted 是稳定排序，其余保持 lock 原序。
    selected = sorted(select(parse_lock(lock)),
                      key=lambda e: 0 if e.landing == PROBE_PATH else 1)
    updated, skipped, failed = [], [], []
    for entry in selected:
        dest = probe_path if entry.landing == PROBE_PATH else os.path.join(ask_dir, dest_name(entry.landing))
        try:
            if sha256_file(dest) == entry.sha:
                skipped.append(dest)
                continue
            data = fetch(f"{RAW_BASE}/{revision}/{entry.repo_path}", proxy)
            if _sha256(data) != entry.sha:
                failed.append((dest, "内容哈希与锁不符（传输损坏/被篡改），未落盘"))
                continue
            install(dest, data, entry.mode)
            updated.append(dest)
        except Exception as e:  # 单个文件失败不拖累其它文件；全部失败原因汇总后一次报出
            failed.append((dest, f"{type(e).__name__}: {e}"[:160]))
    return Report(revision, updated, skipped, failed)


def emit_err(detail, probe_path=PROBE_PATH):
    """投一行 ERR 探针（`data_plane_probes` → 桥 → 企微）。探针脚本本身不在 ⇒ False。"""
    if not os.path.isfile(probe_path):
        return False
    cmd = [sys.executable, probe_path, CHECK, "ERR", detail[:300]]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return r.returncode == 0


def _parse_args(argv):
    p = argparse.ArgumentParser(
        prog="self-update.py",
        description="按 main 当前提交的 data-plane.lock 自更新 askdata 宿主脚本（#3118）")
    # --dir 必填：缺省值会悄悄指向别处（与 lemeng-sync 坚持完整 SHA 同一纪律）。
    p.add_argument("--dir", required=True, help="askdata 脚本目录（生产：/var/lib/askdata）")
    p.add_argument("--proxy", default=DEFAULT_PROXY, help="取 raw / ls-remote 用的 HTTP 代理")
    p.add_argument("--no-self-update", action="store_true", help="关掉自更新（调试/应急）")
    return p.parse_args(argv)


def _fail(detail, emit):
    detail = detail[:300]
    try:
        emit(detail, PROBE_PATH)
    except Exception as e:  # 探针投递失败不能掩盖「自更新失败」本身
        print(f"SELF_UPDATE_PROBE_FAILED {type(e).__name__}: {e}", file=sys.stderr)
    print(f"SELF_UPDATE_FAILED {detail}", file=sys.stderr)
    return 1


def main(argv=None, *, fetch=None, ls_remote=None, emit=None):
    try:
        args = _parse_args(list(argv) if argv is not None else None)
    except SystemExit as e:  # argparse 的用法错(2) / --help(0)
        return int(e.code) if e.code else 0
    if args.no_self_update:
        print("SELF_UPDATE_SKIP (--no-self-update)")
        return 0
    fetch = fetch or http_get
    ls_remote = ls_remote or run_ls_remote
    emit = emit or emit_err
    try:
        report = sync(args.dir, PROBE_PATH, fetch=fetch, ls_remote=ls_remote, proxy=args.proxy)
    except Exception as e:
        return _fail(f"自更新失败：{type(e).__name__}: {e}", emit)
    if report.failed:
        why = "; ".join(f"{os.path.basename(p)}: {reason}" for p, reason in report.failed)
        return _fail(f"脚本落后 main@{report.revision[:10]}，未能更新：{why}", emit)
    print(f"SELF_UPDATE_OK revision={report.revision} "
          f"updated={len(report.updated)} skipped={len(report.skipped)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
