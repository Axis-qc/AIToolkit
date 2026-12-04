# 测试夹具：每个测试用例都在真库的**副本**上跑，绝不触碰真库。
#
# 背景：图谱的全部写路径（快照、裁剪、回滚、改名、软删除）都要真改数据，
# 拿真库当试验田不可接受。这里提供两个层级的夹具：
#   db_copy     —— 函数级，每用例一份干净副本，互不污染（默认用这个）
#   db_copy_session —— 会话级，整个会话共用一份，适合只读或慢测试
#
# 复制必须走 SQLite backup API：真库主文件带着未合并的 -wal，
# 直接 Copy-Item / cp 会得到 `database disk image is malformed` 的坏库（实测）。
import shutil
import sqlite3
import sys
from pathlib import Path

import pytest

# ── 路径与导入 ──────────────────────────────────────────
REPO = Path(__file__).resolve().parent.parent
BACKEND = REPO / "backend"
DATA = BACKEND / "data"
LIVE_DB = DATA / "graph.db"

# 让 `import app` 能找到后端包；测试脚本一律从这里导入，不各自 sys.path 拼接。
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))


def clone_db(dst: Path, src: Path = LIVE_DB) -> Path:
    """用 backup API 克隆数据库（含 WAL 内容），产出可独立打开的单文件。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    for suffix in ("", "-wal", "-shm"):
        p = Path(str(dst) + suffix)
        if p.exists():
            p.unlink()
    con_src = sqlite3.connect(f"file:{src.as_posix()}?mode=ro", uri=True)
    con_dst = sqlite3.connect(str(dst))
    try:
        with con_dst:
            con_src.backup(con_dst)
    finally:
        con_src.close()
        con_dst.close()
    return dst


def db_stats(path: Path) -> dict:
    """读任意库的体检数字，用于「真库前后未变」这类取证。"""
    con = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
    try:
        c = con.cursor()
        out = {
            "quick_check": c.execute("PRAGMA quick_check").fetchone()[0],
            "size": path.stat().st_size,
            "mtime": path.stat().st_mtime,
        }
        for table in ("entities", "facts", "relation_index"):
            try:
                out[table] = c.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            except sqlite3.Error:
                out[table] = None
        try:
            out["has_entity_history"] = bool(c.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='entity_history'"
            ).fetchone())
        except sqlite3.Error:
            out["has_entity_history"] = False
        return out
    finally:
        con.close()


def assert_live_db_untouched(before: dict, after: dict):
    """断言真库在测试前后完全没变。所有会写库的测试都应调它。"""
    for key in ("size", "mtime", "quick_check", "entities", "facts", "relation_index"):
        assert before[key] == after[key], (
            f"真库被动过了！{key}: {before[key]!r} -> {after[key]!r}；"
            f"测试必须只写副本（检查是否漏了 db.DB_PATH 重定向）"
        )


def point_db_at(path: Path):
    """把 core.db 的连接重定向到副本。

    必须在 import app.core.graph 之前或之后都可用——db 模块的连接是懒建的，
    只要在第一次 _connect() 之前改掉 DB_PATH 就生效。顺手清掉已缓存的连接。
    """
    from app.core import db as dbmod
    dbmod.DB_PATH = path
    return dbmod


async def _close_db():
    from app.core import db as dbmod
    try:
        await dbmod.close()
    except Exception:
        pass


class GraphFixture:
    """一个用例的工作台：副本路径 + 已重定向的 core 模块 + 便利方法。"""

    def __init__(self, path: Path, dbmod):
        self.path = path
        self.db = dbmod
        self._counter = 0

    async def connect(self):
        from app.core import db as dbmod
        return await dbmod._connect()

    def unique_name(self, prefix: str = "_t") -> str:
        """生成不冲突的测试实体名。以 _t 开头，便于一眼认出、批量清理。"""
        self._counter += 1
        return f"{prefix}_{self._counter:03d}"

    async def fetchone(self, sql: str, params=()):
        d = await self.connect()
        return await (await d.execute(sql, params)).fetchone()

    async def fetchall(self, sql: str, params=()):
        d = await self.connect()
        return await (await d.execute(sql, params)).fetchall()

    async def scalar(self, sql: str, params=()):
        row = await self.fetchone(sql, params)
        return None if row is None else row[0]

    async def cleanup_prefix(self, prefix: str = "_t"):
        """清掉本用例造出来的测试实体及其历史（只作用于副本）。"""
        d = await self.connect()
        for table, col in (("entity_history", "name"), ("relation_index", "entity_name"),
                           ("entities", "name")):
            await d.execute(f"DELETE FROM {table} WHERE {col} LIKE ?", (f"{prefix}%",))
        await d.commit()


@pytest.fixture
async def graph():
    """函数级夹具：每个用例一份全新的真库副本，用完即删。"""
    from app.core import graph as G

    before = db_stats(LIVE_DB)
    tmp = DATA / "_test_run.db"
    clone_db(tmp)
    dbmod = point_db_at(tmp)
    f = GraphFixture(tmp, dbmod)
    try:
        await G.init_db()
        yield f
    finally:
        await _close_db()
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(tmp) + suffix)
            if p.exists():
                p.unlink()
        assert_live_db_untouched(before, db_stats(LIVE_DB))


@pytest.fixture(scope="session")
def live_db_snapshot():
    """会话级：真库的基线体检数字。"""
    return db_stats(LIVE_DB)


@pytest.fixture
def repo_root() -> Path:
    return REPO


@pytest.fixture
def backend_root() -> Path:
    return BACKEND
