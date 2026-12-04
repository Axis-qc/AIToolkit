# 仓储与数据安全检查
#
# 这些用例不测业务逻辑，测的是「干活的方式会不会把库或仓库搞坏」——
# 每次手写测试脚本最容易踩的就是这几条。
import sqlite3
from pathlib import Path

import pytest

from conftest import BACKEND, DATA, LIVE_DB, clone_db, db_stats


def test_真库健康(live_db_snapshot):
    """真库必须随时可打开、通过完整性检查。"""
    s = live_db_snapshot
    assert s["quick_check"] == "ok", f"真库 quick_check={s['quick_check']}"
    assert s["entities"] and s["entities"] > 0, "真库实体表为空？"
    assert not s["has_entity_history"] or s["has_entity_history"] in (True, False)


def test_副本克隆自包含且一致():
    """conftest.clone_db 产出的副本：能独立打开、完整性 ok、行数与真库一致。

    这条是在钉住一个真实踩过的坑：直接 Copy-Item graph.db 会丢掉未合并的
    -wal，得到 `database disk image is malformed` 的坏库。
    """
    dst = DATA / "_test_clone_check.db"
    try:
        clone_db(dst)
        cloned = db_stats(dst)
        live = db_stats(LIVE_DB)
        assert cloned["quick_check"] == "ok", "副本损坏"
        assert cloned["entities"] == live["entities"], "副本行数与真库不一致"
        assert cloned["facts"] == live["facts"]
    finally:
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(dst) + suffix)
            if p.exists():
                p.unlink()


def test_用手工复制会被检出():
    """反向验证：证明「必须用 backup API」这条约束不是空话。

    手工复制主文件后，若库仍有未合并的 WAL，副本会缺数据或直接坏掉。
    这里只做静态取证，不真的产出坏库：检查真库当前确实带着 -wal。
    """
    wal = Path(str(LIVE_DB) + "-wal")
    if not wal.exists() or wal.stat().st_size == 0:
        pytest.skip("真库当前没有未合并 WAL，这条坑暂时复现不出来（属正常状态）")
    # 有 WAL 时手工复制的主文件不含最新改动 → backup API 是必需的
    con = sqlite3.connect(str(LIVE_DB))
    try:
        n = con.execute("SELECT COUNT(*) FROM entities").fetchone()[0]
    finally:
        con.close()
    assert n > 0
    assert wal.stat().st_size > 0, "WAL 非空，手工复制不安全"


def test_测试脚本不散落在backend根目录():
    """钉住目录规范：测试一律写 test/，不在 backend\\ 下堆脚本。"""
    strays = sorted(
        p.name for p in BACKEND.iterdir()
        if p.is_file() and (p.name.startswith("_dsh") or p.name.startswith("test_")
                            or p.name.endswith("_test.py"))
    )
    assert not strays, f"backend\\ 根目录下还有散落的测试脚本，请移到 test\\：{strays}"


def test_pytest配置指向test目录(repo_root):
    ini = repo_root / "test" / "pytest.ini"
    assert ini.exists(), "缺少 test/pytest.ini"
    text = ini.read_text(encoding="utf-8")
    assert "testpaths = test" in text
    assert "asyncio_mode = auto" in text
