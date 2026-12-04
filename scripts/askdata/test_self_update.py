#!/usr/bin/env python3
"""self-update.py 的回归测试（#3118）：宿主脚本按 main 当前提交的 data-plane.lock 自更新。

为什么要它：导出脚本是**宿主脚本**（不随应用镜像走），此前靠人工 curl 落到应用机——
仓里改了脚本、机器上还是旧版，且没有任何判据能发现（与 2026-12-04「job 读冻结卷却一直绿」
同族）。这里把自更新的判据逐条钉死：

  1. lock 首行自校验（sha256-of-rest）：篡改 / 截断 / 缺首行都必须响亮失败；
  2. 只管白名单落地路径：`/var/lib/askdata/` 与 `/opt/lemeng-emit-probe.py`；
     前缀仿冒（`/var/lib/askdata-evil/`）与路径穿越（`..` / 子目录）一律拒绝；
  3. 只按 main 的**完整 SHA** 取文件（URL 里不许出现分支名）；
  4. sha256 相同跳过、不同才更新；内容哈希不符 ⇒ 不碰目标文件、不留临时文件；
  5. 覆盖走「同目录临时文件 + rename」（就地覆写会撕裂正在执行的脚本）；
  6. 失败 ⇒ 投 askdata_scripts_stale ERR 探针 + 退出 1（调用方照常导出）。

零依赖：只用标准库 unittest（与 test_watermark.py 同约定）。
"""
import hashlib
import importlib.util
import os
import stat
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def _load():
    spec = importlib.util.spec_from_file_location(
        "askdata_self_update_test", os.path.join(HERE, "self-update.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


su = _load()

SHA = "2cc2281c59206e9f0dfcc8289bf245180b30131b"


def make_lock(entries):
    """与 scripts/lemeng/data-plane-lock.mjs 的 buildLockText **逐字节同形**。

    entries: [(repo_path, landing, mode, data_bytes), ...]
    """
    body = "".join(
        f"{hashlib.sha256(data).hexdigest()} {repo_path} {landing} {mode}\n"
        for repo_path, landing, mode, data in entries)
    return f"sha256-of-rest {hashlib.sha256(body.encode()).hexdigest()}\n{body}".encode()


class _Env:
    """临时目录 + 可注入的 fetch / ls_remote / emit。"""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="askdata-self-update-")
        self.ask_dir = os.path.join(self.root, "ask")
        os.makedirs(self.ask_dir)
        self.probe_path = os.path.join(self.root, "lemeng-emit-probe.py")
        self.urls = []          # 实际请求过的 URL
        self.by_url = {}        # url → bytes
        self.emitted = []       # [(check, verdict, detail)]

    def fetch(self, url, proxy):
        self.urls.append(url)
        if url not in self.by_url:
            raise OSError(f"unexpected url {url}")
        return self.by_url[url]

    def ls_remote(self, repo_url, proxy):
        return SHA

    def emit(self, detail, probe_path):
        self.emitted.append((su.CHECK, "ERR", detail))
        return True

    def stage(self, entries):
        """按 entries 生成 lock 与各文件内容，登记到 by_url。"""
        self.by_url[f"{su.RAW_BASE}/{SHA}/{su.LOCK_PATH}"] = make_lock(entries)
        for repo_path, _landing, _mode, data in entries:
            self.by_url[f"{su.RAW_BASE}/{SHA}/{repo_path}"] = data

    def put_local(self, name, data, mode=0o644):
        path = os.path.join(self.ask_dir, name)
        with open(path, "wb") as f:
            f.write(data)
        os.chmod(path, mode)
        return path


class VerifyLockTest(unittest.TestCase):
    def test_完好的锁返回首行自校验值(self):
        lock = make_lock([("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"x")])
        self.assertEqual(su.verify_lock(lock), lock.split(b"\n", 1)[0].split()[1].decode())

    def test_正文被改一字节即失败(self):
        lock = bytearray(make_lock([("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"x")]))
        lock[-2] = ord("0") if lock[-2] != ord("0") else ord("1")
        with self.assertRaises(su.LockError):
            su.verify_lock(bytes(lock))

    def test_截断成只剩首行也失败(self):
        lock = make_lock([("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"x")])
        with self.assertRaises(su.LockError):
            su.verify_lock(lock.split(b"\n", 1)[0])

    def test_缺首行键即失败(self):
        with self.assertRaises(su.LockError):
            su.verify_lock(b"not-a-lock\nbody\n")
        with self.assertRaises(su.LockError):
            su.verify_lock(b"")


class ParseLockTest(unittest.TestCase):
    def test_四列解析_跳过空行(self):
        lock = make_lock([
            ("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"a"),
            ("scripts/askdata/b.sh", "/var/lib/askdata/b.sh", "0755", b"b"),
        ])
        entries = su.parse_lock(lock)
        self.assertEqual([(e.repo_path, e.landing, e.mode) for e in entries], [
            ("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644"),
            ("scripts/askdata/b.sh", "/var/lib/askdata/b.sh", "0755"),
        ])
        self.assertEqual(entries[0].sha, hashlib.sha256(b"a").hexdigest())

    def test_列数不对即失败(self):
        with self.assertRaises(su.LockError):
            su.parse_lock(b"sha256-of-rest x\nonly three tokens here\n")


class SelectTest(unittest.TestCase):
    def _e(self, landing):
        return su.Entry("0" * 64, "r", landing, "0644")

    def test_只选白名单(self):
        chosen = su.select([
            self._e("/var/lib/askdata/a.py"),
            self._e("/opt/lemeng-emit-probe.py"),
            # 下面这些都在真 lock 里存在，但绝不能由本工具去碰
            self._e("/opt/lemeng-materialize.sh"),
            self._e("/opt/lemeng-sync.sh"),
            self._e("/var/lib/askdata-evil/x.py"),   # 前缀仿冒
        ])
        self.assertEqual([e.landing for e in chosen],
                         ["/var/lib/askdata/a.py", "/opt/lemeng-emit-probe.py"])

    def test_落地路径含穿越或子目录即失败(self):
        for bad in ("/var/lib/askdata/../etc/passwd", "/var/lib/askdata/sub/x.py",
                    "/var/lib/askdata/", "/var/lib/askdata/."):
            with self.assertRaises(su.LockError, msg=bad):
                su.select([self._e(bad)])


class ResolveMainShaTest(unittest.TestCase):
    def test_解析完整四十位(self):
        self.assertEqual(su.resolve_main_sha(f"{SHA}\trefs/heads/main\n"),
                         SHA)

    def test_非四十位或没有_main_引用即失败(self):
        for bad in ("2cc2281c\trefs/heads/main\n",          # 短 sha
                    f"{SHA}\trefs/heads/dev\n",             # 不是 main
                    "", "fatal: could not resolve host\n"):
            with self.assertRaises(su.LockError, msg=bad):
                su.resolve_main_sha(bad)


class InstallTest(unittest.TestCase):
    def test_覆盖内容_设权限_不留临时文件(self):
        with tempfile.TemporaryDirectory() as d:
            dest = os.path.join(d, "sync-and-run.sh")
            with open(dest, "w") as f:
                f.write("old")
            su.install(dest, b"new", "0755")
            with open(dest, "rb") as f:
                self.assertEqual(f.read(), b"new")
            self.assertEqual(stat.S_IMODE(os.stat(dest).st_mode), 0o755)
            self.assertEqual(os.listdir(d), ["sync-and-run.sh"])


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.env = _Env()

    def test_只更新变化的_相同跳过_顺序是探针优先(self):
        self.env.stage([
            ("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"a-new"),
            ("scripts/askdata/b.py", "/var/lib/askdata/b.py", "0644", b"b-same"),
            ("scripts/lemeng/emit-probe.py", "/opt/lemeng-emit-probe.py", "0755", b"probe"),
            ("scripts/lemeng/materialize.sh", "/opt/lemeng-materialize.sh", "0755", b"nope"),
        ])
        self.env.put_local("a.py", b"a-old")
        self.env.put_local("b.py", b"b-same")

        report = su.sync(self.env.ask_dir, self.env.probe_path,
                         fetch=self.env.fetch, ls_remote=self.env.ls_remote)

        self.assertEqual(report.revision, SHA)
        self.assertEqual([os.path.basename(p) for p in report.updated],
                         ["lemeng-emit-probe.py", "a.py"])   # 探针优先：后面报错要用它
        self.assertEqual([os.path.basename(p) for p in report.skipped], ["b.py"])
        self.assertEqual(report.failed, [])
        with open(os.path.join(self.env.ask_dir, "a.py"), "rb") as f:
            self.assertEqual(f.read(), b"a-new")
        # 只按完整 SHA 取文件：任何 URL 都不许带分支名
        self.assertTrue(all(f"/{SHA}/" in u for u in self.env.urls), self.env.urls)
        # 白名单外的条目没被取、也没被写
        self.assertFalse(any(u.endswith("scripts/lemeng/materialize.sh") for u in self.env.urls))
        self.assertFalse(os.path.exists(os.path.join(self.env.root, "opt", "lemeng-materialize.sh")))

    def test_内容哈希不符_不碰目标_不留临时文件(self):
        self.env.stage([("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"a-new")])
        # 让服务器返回与锁不符的内容（模拟传输损坏 / 被中间篡改）
        self.env.by_url[f"{su.RAW_BASE}/{SHA}/scripts/askdata/a.py"] = b"tampered"
        self.env.put_local("a.py", b"a-old")

        report = su.sync(self.env.ask_dir, self.env.probe_path,
                         fetch=self.env.fetch, ls_remote=self.env.ls_remote)

        self.assertEqual(len(report.failed), 1)
        self.assertIn("a.py", report.failed[0][0])
        with open(os.path.join(self.env.ask_dir, "a.py"), "rb") as f:
            self.assertEqual(f.read(), b"a-old")
        self.assertEqual(sorted(os.listdir(self.env.ask_dir)), ["a.py"])

    def test_锁被篡改_不取任何文件(self):
        self.env.stage([("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"a-new")])
        lock_url = f"{su.RAW_BASE}/{SHA}/{su.LOCK_PATH}"
        self.env.by_url[lock_url] = self.env.by_url[lock_url][:-1] + b"0"   # 改末字节
        self.env.put_local("a.py", b"a-old")

        with self.assertRaises(su.LockError):
            su.sync(self.env.ask_dir, self.env.probe_path,
                    fetch=self.env.fetch, ls_remote=self.env.ls_remote)
        self.assertEqual(self.env.urls, [lock_url])
        with open(os.path.join(self.env.ask_dir, "a.py"), "rb") as f:
            self.assertEqual(f.read(), b"a-old")


class MainTest(unittest.TestCase):
    def _main(self, env, *extra):
        return su.main(["--dir", env.ask_dir, "--proxy", "http://127.0.0.1:1", *extra],
                       fetch=env.fetch, ls_remote=env.ls_remote, emit=env.emit)

    def test_成功_退出零_不投探针(self):
        env = _Env()
        env.stage([("scripts/askdata/a.py", "/var/lib/askdata/a.py", "0644", b"a")])
        self.assertEqual(self._main(env), 0)
        self.assertEqual(env.emitted, [])

    def test_失败_投一次_ERR_探针并退出壹(self):
        env = _Env()   # 什么都不给：ls-remote 之后取锁就失败
        self.assertEqual(self._main(env), 1)
        self.assertEqual(len(env.emitted), 1)
        check, verdict, _detail = env.emitted[0]
        self.assertEqual((check, verdict), ("askdata_scripts_stale", "ERR"))

    def test_关掉自更新_什么都不做(self):
        env = _Env()
        self.assertEqual(self._main(env, "--no-self-update"), 0)
        self.assertEqual(env.urls, [])

    def test_缺_dir_用法错退出贰(self):
        self.assertEqual(su.main([], fetch=None, ls_remote=None, emit=None), 2)


if __name__ == "__main__":
    unittest.main()
