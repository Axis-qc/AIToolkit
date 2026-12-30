"""
数据库连接 + 初始化 + 自动清理。
从 core/graph.py 拆出，仅供内部模块 import。
"""
import asyncio
import json
from datetime import datetime, timedelta
from pathlib import Path

import aiosqlite

from .config import settings

DB_PATH = Path(__file__).resolve().parent.parent.parent / "data" / "graph.db"
_db = None
_db_lock = asyncio.Lock()

# ── 时间戳规范 ──────────────────────────────────────────
# 写入统一用冒号格式，取值一律走 now_ts()，不在各模块自己拼 now。
# 存的是本机本地时间，格式不带时区标记；读取侧 parse_ts 按本地时间解读。
# 写入与读取必须成对修改，只改一侧会产生固定时差（历史上这里存的是 UTC）。
TS_FORMAT = "%Y:%m:%d:%H:%M:%S"
TS_FALLBACK_FORMAT = "%Y:%m:%d:%H:%M:%S.%f"


def now_ts() -> str:
    """当前本地时间的规范时间戳字符串（冒号格式）。

    所有写入路径统一调这里，不再各模块自己 strftime。
    """
    return datetime.now().strftime(TS_FORMAT)


def parse_ts(value: str | None) -> datetime | None:
    """解析时间戳，兼容历史遗留格式，失败返回 None。

    支持：冒号格式（现行规范，按本地时间解读）、带微秒的冒号格式、ISO 8601
    （历史数据带时区偏移，换算成本地时间后返回）。
    返回不带时区信息的本地时间 datetime，便于直接与 datetime.now() 比较。
    """
    if not value or not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    for fmt in (TS_FORMAT, TS_FALLBACK_FORMAT):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            pass
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone().replace(tzinfo=None)
    return parsed


def retention_hours() -> float:
    """废弃内容的保留窗口（小时），读配置，默认 24。"""
    try:
        hours = float(settings.deprecated_retention_hours)
    except (TypeError, ValueError):
        return 24.0
    return hours if hours > 0 else 24.0


def history_versions() -> int:
    """每个实体保留的历史版本数，读配置，默认 5。

    就地修改（改正文/类型/关系/属性）不像软删除那样有恢复通道，
    快照是唯一回退点。只存文本字段，不含 embedding——
    实测向量占库体积 27.8MB/35.9MB，跟着历史存会把代价放大几十倍。
    """
    try:
        keep = int(settings.entity_history_versions)
    except (TypeError, ValueError):
        return 5
    return keep if keep > 0 else 5


def _ensure_dir():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)


async def _ensure_history_stale_check(db):
    """保证 entity_history.stale_check 存在且是整数列，存量库就地升级。

    分三种情况：列不存在就按 INTEGER 加上；已存在且类型正确则什么都不做；
    早期版本按 TEXT 补过这一列，值被存成字符串 '0'/'1'，读出来 bool('0') 为 True
    会让「不参与过时检查」这个开关在回滚后失效。SQLite 的列亲和性无法用 CAST
    改掉，只能重建整表把值按整数重写。整段幂等，重复执行无副作用。
    """
    cols = await (await db.execute("PRAGMA table_info(entity_history)")).fetchall()
    col = next((c for c in cols if c["name"] == "stale_check"), None)
    if col is None:
        await db.execute(
            "ALTER TABLE entity_history ADD COLUMN stale_check INTEGER NOT NULL DEFAULT 1"
        )
        await db.commit()
        return
    if (col["type"] or "").upper().startswith("INT"):
        return

    # 重建表：新表沿用建表语句的定义，数据按整数搬过去
    names = [c["name"] for c in cols]
    select_parts = [
        "CAST(stale_check AS INTEGER) AS stale_check" if n == "stale_check" else n
        for n in names
    ]
    await db.execute("DROP TABLE IF EXISTS entity_history_new")
    await db.execute("""
        CREATE TABLE entity_history_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            version INTEGER NOT NULL,
            changed_at TEXT NOT NULL,
            change_kind TEXT DEFAULT '',
            change_note TEXT DEFAULT '',
            name_at_snapshot TEXT DEFAULT '',
            type TEXT DEFAULT '',
            content TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            keywords TEXT DEFAULT '[]',
            match_keywords TEXT NOT NULL DEFAULT '[]',
            scope TEXT NOT NULL DEFAULT 'unknown',
            project_domain TEXT DEFAULT NULL,
            relations TEXT DEFAULT '[]',
            properties TEXT DEFAULT '{}',
            importance INTEGER DEFAULT 1,
            pinned INTEGER DEFAULT 0,
            is_root INTEGER DEFAULT 0,
            stale_check INTEGER NOT NULL DEFAULT 1,
            stale_marked_at TEXT DEFAULT NULL,
            verified_until TEXT DEFAULT NULL,
            created_at TEXT DEFAULT NULL,
            updated_at TEXT DEFAULT NULL
        )
    """)
    await db.execute(
        f"INSERT INTO entity_history_new ({', '.join(names)}) "
        f"SELECT {', '.join(select_parts)} FROM entity_history"
    )
    await db.execute("DROP TABLE entity_history")
    await db.execute("ALTER TABLE entity_history_new RENAME TO entity_history")
    await db.execute("""
        CREATE INDEX IF NOT EXISTS idx_entity_history_name
        ON entity_history(name, version DESC)
    """)
    await db.commit()


async def _connect():
    global _db
    if _db is not None:
        return _db
    async with _db_lock:
        if _db is not None:
            return _db
        _ensure_dir()
        _db = await aiosqlite.connect(str(DB_PATH))
        await _db.execute("PRAGMA journal_mode=WAL")
        await _db.execute("PRAGMA synchronous=NORMAL")
        _db.row_factory = aiosqlite.Row
        return _db


async def _ensure_entity_id(db):
    """保证 entities 以自增 id 为主键、name 为唯一索引，存量库就地重建。

    id 是关系的引用目标：entities.relations 与都按 id 指向，改名只改 name，
    引用侧不受影响。此前 name 既是主键又是引用键，改名必须把所有引用一起
    改写，漏掉任何一处就丢关系（2026-12-08 复现确认过真源被漏改）。
    SQLite 改主键只能重建表，整段幂等，重复执行无副作用。
    """
    cols = await (await db.execute("PRAGMA table_info(entities)")).fetchall()
    if any(c["name"] == "id" for c in cols):
        return
    names = [c["name"] for c in cols]
    await db.execute("DROP TABLE IF EXISTS entities_new")
    await db.execute("""
        CREATE TABLE entities_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            type TEXT NOT NULL,
            content TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            keywords TEXT DEFAULT '[]',
            match_keywords TEXT NOT NULL DEFAULT '[]',
            scope TEXT NOT NULL DEFAULT 'unknown',
            project_domain TEXT DEFAULT NULL,
            relations TEXT DEFAULT '[]',
            properties TEXT DEFAULT '{}',
            importance INTEGER NOT NULL DEFAULT 1,
            pinned INTEGER NOT NULL DEFAULT 0,
            is_root INTEGER NOT NULL DEFAULT 0,
            stale_check INTEGER NOT NULL DEFAULT 1,
            created_at TEXT DEFAULT NULL,
            updated_at TEXT DEFAULT NULL,
            deprecated_at TEXT DEFAULT NULL,
            stale_marked_at TEXT DEFAULT NULL,
            verified_until TEXT DEFAULT NULL,
            embedding TEXT DEFAULT NULL
        )
    """)
    await db.execute(
        f"INSERT INTO entities_new ({', '.join(names)}) "
        f"SELECT {', '.join(names)} FROM entities"
    )
    await db.execute("DROP TABLE entities")
    await db.execute("ALTER TABLE entities_new RENAME TO entities")
    await db.commit()


async def init_db():
    db = await _connect()
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS entities (
            name TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            content TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            keywords TEXT DEFAULT '[]',
            match_keywords TEXT NOT NULL DEFAULT '[]',
            scope TEXT NOT NULL DEFAULT 'unknown',
            project_domain TEXT DEFAULT NULL,
            relations TEXT DEFAULT '[]',
            properties TEXT DEFAULT '{}',
            importance INTEGER NOT NULL DEFAULT 1,
            pinned INTEGER NOT NULL DEFAULT 0,
            is_root INTEGER NOT NULL DEFAULT 0,
            stale_check INTEGER NOT NULL DEFAULT 1,
            created_at TEXT DEFAULT NULL,
            updated_at TEXT DEFAULT NULL,
            deprecated_at TEXT DEFAULT NULL,
            embedding TEXT DEFAULT NULL
        );
        CREATE TABLE IF NOT EXISTS relation_index (
            entity_name TEXT NOT NULL,
            target_name TEXT NOT NULL,
            rel_type TEXT NOT NULL,
            deprecated_at TEXT DEFAULT NULL,
            PRIMARY KEY (entity_name, target_name, rel_type)
        );
        CREATE TABLE IF NOT EXISTS relations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            from_type TEXT NOT NULL,
            from_name TEXT NOT NULL,
            to_type TEXT NOT NULL DEFAULT '',
            to_name TEXT NOT NULL,
            rel_type TEXT NOT NULL,
            properties TEXT DEFAULT '{}',
            UNIQUE(from_type, from_name, to_name, rel_type)
        );
        CREATE TABLE IF NOT EXISTS facts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            content TEXT NOT NULL,
            type TEXT NOT NULL DEFAULT 'fact',
            ts TEXT NOT NULL,
            about_entities TEXT DEFAULT '[]',
            deprecated_at TEXT DEFAULT NULL
        );
        CREATE TABLE IF NOT EXISTS tombstones (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            ref TEXT NOT NULL,
            type TEXT DEFAULT '',
            content TEXT DEFAULT '',
            detail TEXT DEFAULT '{}',
            deprecated_at TEXT DEFAULT NULL,
            purged_at TEXT DEFAULT NULL
        );
        CREATE TABLE IF NOT EXISTS entity_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            version INTEGER NOT NULL,
            changed_at TEXT NOT NULL,
            change_kind TEXT DEFAULT '',
            change_note TEXT DEFAULT '',
            name_at_snapshot TEXT DEFAULT '',
            type TEXT DEFAULT '',
            content TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            keywords TEXT DEFAULT '[]',
            match_keywords TEXT NOT NULL DEFAULT '[]',
            scope TEXT NOT NULL DEFAULT 'unknown',
            project_domain TEXT DEFAULT NULL,
            relations TEXT DEFAULT '[]',
            properties TEXT DEFAULT '{}',
            importance INTEGER DEFAULT 1,
            pinned INTEGER DEFAULT 0,
            is_root INTEGER DEFAULT 0,
            stale_check INTEGER NOT NULL DEFAULT 1,
            stale_marked_at TEXT DEFAULT NULL,
            verified_until TEXT DEFAULT NULL,
            created_at TEXT DEFAULT NULL,
            updated_at TEXT DEFAULT NULL
        );
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            file_path TEXT NOT NULL,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS conversation_mentions (
            conv_id TEXT,
            entity_name TEXT,
            PRIMARY KEY (conv_id, entity_name)
        );
    """)
    # ── 旧字段兼容（已有数据库升级） ──
    for col in ("content", "relations"):
        try:
            await db.execute(f"ALTER TABLE entities ADD COLUMN {col} TEXT DEFAULT ''")
        except Exception:
            pass
    for col in ("created_at", "updated_at"):
        try:
            await db.execute(f"ALTER TABLE entities ADD COLUMN {col} TEXT DEFAULT NULL")
        except Exception:
            pass
    try:
        await db.execute("ALTER TABLE relations ADD COLUMN to_type TEXT NOT NULL DEFAULT ''")
    except Exception:
        pass
    try:
        await db.execute("ALTER TABLE entities ADD COLUMN deprecated_at TEXT DEFAULT NULL")
    except Exception:
        pass
    try:
        await db.execute("ALTER TABLE facts ADD COLUMN deprecated_at TEXT DEFAULT NULL")
    except Exception:
        pass
    try:
        await db.execute("ALTER TABLE entities ADD COLUMN importance INTEGER NOT NULL DEFAULT 1")
    except Exception:
        pass
    try:
        await db.execute("ALTER TABLE entities ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
    except Exception:
        pass
    try:
        await db.execute("ALTER TABLE relations ADD COLUMN deprecated_at TEXT DEFAULT NULL")
    except Exception:
        pass
    try:
        await db.execute("ALTER TABLE entities ADD COLUMN is_root INTEGER NOT NULL DEFAULT 0")
    except Exception:
        pass
    # ── 实体级是否参与过时检查（0 = 永远不带 stale 档位）──
    try:
        await db.execute("ALTER TABLE entities ADD COLUMN stale_check INTEGER NOT NULL DEFAULT 1")
    except Exception:
        pass
    # ── 过时标注结构化（替代正文里写标注再文本匹配）──
    for col in ("stale_marked_at", "verified_until"):
        try:
            await db.execute(f"ALTER TABLE entities ADD COLUMN {col} TEXT DEFAULT NULL")
        except Exception:
            pass
    # ── 语义检索向量列 ──
    # 既有库（2026-09 之前建的）早已带这一列但源码里没有，
    # 这里补齐建表与迁移，否则从源码重建的库会少这一列、新旧库行为不一致。
    try:
        await db.execute("ALTER TABLE entities ADD COLUMN embedding TEXT DEFAULT NULL")
    except Exception:
        pass
    # ── 分层检索字段：summary（编码主料）与 keywords（别名表）──
    # 正文不再进编码，改为 summary 承担；keywords 只写正文里没有的说法。
    # 两列都可空，空时编码回退到旧口径（正文前 400 字），存量库不加这两列
    # 会让 SELECT 报 no such column。
    # stale_check 同理：graph_crud 的 _HISTORY_COLS 早在加列时就带上了它，
    # 但建表与迁移这里都没跟上，导致存量库任何走快照的写入都报
    # "table entity_history has no column named stale_check"（已实体全无法改写）。
    # 元组第三项是整个列类型声明，不能统一写死 TEXT：stale_check 是整数列，
    # 建成 TEXT 会把 0 存成字符串 '0'，读出来 bool('0') 为 True，开关失效。
    for table, col, decl in (
        ("entities", "summary", "TEXT DEFAULT ''"),
        ("entities", "keywords", "TEXT DEFAULT '[]'"),
        ("entity_history", "summary", "TEXT DEFAULT ''"),
        ("entity_history", "keywords", "TEXT DEFAULT '[]'"),
    ):
        try:
            await db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
        except Exception:
            pass
    # ── 实体匹配关键词 / 适用范围 / 项目域（幂等补列）──
    # entities 与 entity_history 同步加三列，历史快照/回滚才能带上。
    for table in ("entities", "entity_history"):
        for col, decl in (
            ("match_keywords", "TEXT NOT NULL DEFAULT '[]'"),
            ("scope", "TEXT NOT NULL DEFAULT 'unknown'"),
            ("project_domain", "TEXT DEFAULT NULL"),
        ):
            try:
                await db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
            except Exception:
                pass
    await _ensure_history_stale_check(db)
    await _ensure_entity_id(db)
    # 项目域计分索引：让只扫 scope='project' 的签名查询与索引重建走覆盖索引，
    # 不必每次调用都全表扫描 entities。
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_entities_domain
            ON entities(scope, project_domain, updated_at, match_keywords)
            WHERE deprecated_at IS NULL
        """)
    except Exception:
        pass
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_entities_stale ON entities(stale_marked_at)
        """)
    except Exception:
        pass
    # 向量缓存的兜底校验要读全表 (name, updated_at)。实测无索引时这条查询
    # 78ms（行宽 13KB，必须读整页），建成覆盖索引后 0.16ms——缓存能不能做到
    # 「常态零成本」全靠它。列顺序按 deprecated_at 过滤 + updated_at + name 排。
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_entities_ver
            ON entities(deprecated_at, updated_at, name)
        """)
    except Exception:
        pass
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_tombstones_kind ON tombstones(kind)
        """)
    except Exception:
        pass
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_ri_target ON relation_index(target_name)
        """)
    except Exception:
        pass
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_ri_dep ON relation_index(deprecated_at)
        """)
    except Exception:
        pass
    try:
        await db.execute("""
            CREATE INDEX IF NOT EXISTS idx_entity_history_name
            ON entity_history(name, version DESC)
        """)
    except Exception:
        pass
    # 清理已有重复事实，然后创建唯一索引
    await db.execute("""
        DELETE FROM facts WHERE id NOT IN (
            SELECT MIN(id) FROM facts GROUP BY content, type, about_entities
        )
    """)
    try:
        await db.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS idx_facts_unique
            ON facts(content, type, about_entities)
        """)
    except Exception:
        pass

    await db.commit()
    await cleanup_expired()


async def close():
    global _db
    if _db is not None:
        await _db.close()
        _db = None


async def cleanup_expired():
    """把超过保留窗口的软删除内容移入墓地，然后物理删除原行。

    窗口由 settings.deprecated_retention_hours 决定，默认 24 小时。
    实体和事实在删除前会把内容写进 tombstones，这样整理流程
    「我出清单、你确认、再执行」跨天回来也还能查到被清掉的东西。
    """
    db = await _connect()
    hours = retention_hours()
    deadline = (datetime.now() - timedelta(hours=hours)).strftime(TS_FORMAT)
    purged_at = now_ts()

    # 实体：先入墓再删
    cur = await db.execute(
        "SELECT name, type, content, summary, keywords, match_keywords, scope, project_domain, "
        "relations, properties, "
        "importance, pinned, is_root, created_at, updated_at, deprecated_at FROM entities "
        "WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?",
        (deadline,),
    )
    for row in await cur.fetchall():
        detail = {
            "summary": row["summary"] or "",
            "keywords": row["keywords"] or "[]",
            "match_keywords": row["match_keywords"] or "[]",
            "scope": row["scope"] or "unknown",
            "project_domain": row["project_domain"],
            "relations": row["relations"] or "[]",
            "properties": row["properties"] or "{}",
            "importance": row["importance"],
            "pinned": bool(row["pinned"]),
            "is_root": bool(row["is_root"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }
        await db.execute(
            "INSERT INTO tombstones (kind, ref, type, content, detail, deprecated_at, purged_at) "
            "VALUES ('entity', ?, ?, ?, ?, ?, ?)",
            (row["name"], row["type"], row["content"] or "",
             json.dumps(detail, ensure_ascii=False), row["deprecated_at"], purged_at),
        )

    # 事实：先入墓再删
    cur = await db.execute(
        "SELECT id, content, type, about_entities, deprecated_at FROM facts "
        "WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?",
        (deadline,),
    )
    for row in await cur.fetchall():
        detail = {"about_entities": row["about_entities"] or "[]"}
        await db.execute(
            "INSERT INTO tombstones (kind, ref, type, content, detail, deprecated_at, purged_at) "
            "VALUES ('fact', ?, ?, ?, ?, ?, ?)",
            (str(row["id"]), row["type"], row["content"] or "",
             json.dumps(detail, ensure_ascii=False), row["deprecated_at"], purged_at),
        )

    # 关系索引：入墓后删（保留来源与去向，便于事后追溯）
    cur = await db.execute(
        "SELECT entity_name, target_name, rel_type, deprecated_at FROM relation_index "
        "WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?",
        (deadline,),
    )
    for row in await cur.fetchall():
        detail = {"from": row["entity_name"], "to": row["target_name"], "rel_type": row["rel_type"]}
        await db.execute(
            "INSERT INTO tombstones (kind, ref, type, content, detail, deprecated_at, purged_at) "
            "VALUES ('relation', ?, ?, '', ?, ?, ?)",
            (row["entity_name"], row["target_name"] or "",
             json.dumps(detail, ensure_ascii=False), row["deprecated_at"], purged_at),
        )

    await db.execute("DELETE FROM entities WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?", (deadline,))
    await db.execute("DELETE FROM relation_index WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?", (deadline,))
    await db.execute("DELETE FROM relations WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?", (deadline,))
    await db.execute("DELETE FROM facts WHERE deprecated_at IS NOT NULL AND deprecated_at <= ?", (deadline,))
    # 实体被物理清掉后，它的历史快照也没有回滚对象了，一并裁掉；
    # 顺带把各实体超出版本上限的旧快照收掉（写入路径已即时裁，这里是兜底）。
    await db.execute(
        "DELETE FROM entity_history WHERE name NOT IN (SELECT name FROM entities)"
    )
    await prune_entity_history(db)
    await db.commit()


async def prune_entity_history(db, name: str | None = None):
    """把超过 history_versions() 的旧版本裁掉，每个实体只留最近 N 版。

    在写入快照后、以及 cleanup_expired 收尾时各调一次，日常写入即时收敛，
    不会等到下次重启才清理。传 name 时只裁该实体（写入路径用）。
    """
    keep = history_versions()
    if name is not None:
        await db.execute(
            "DELETE FROM entity_history WHERE name=? AND version <= ("
            "  SELECT MAX(version) FROM entity_history WHERE name=?"
            ") - ?",
            (name, name, keep),
        )
        return
    await db.execute(
        "DELETE FROM entity_history WHERE id NOT IN ("
        "  SELECT id FROM ("
        "    SELECT id, ROW_NUMBER() OVER ("
        "      PARTITION BY name ORDER BY version DESC"
        "    ) AS rn FROM entity_history"
        "  ) WHERE rn <= ?"
        ")",
        (keep,),
    )


async def list_tombstones(kind: str | None = None, limit: int = 200) -> list[dict]:
    """查看已过保留窗口、被物理删除的内容（墓地）。

    只在 cleanup_expired 真正清库后才有数据，用于事后追溯。
    """
    db = await _connect()
    if kind:
        cur = await db.execute(
            "SELECT id, kind, ref, type, content, detail, deprecated_at, purged_at "
            "FROM tombstones WHERE kind=? ORDER BY purged_at DESC, id DESC LIMIT ?",
            (kind, limit),
        )
    else:
        cur = await db.execute(
            "SELECT id, kind, ref, type, content, detail, deprecated_at, purged_at "
            "FROM tombstones ORDER BY purged_at DESC, id DESC LIMIT ?",
            (limit,),
        )
    result = []
    for r in await cur.fetchall():
        try:
            detail = json.loads(r["detail"] or "{}")
        except (json.JSONDecodeError, TypeError):
            detail = {}
        result.append({
            "id": r["id"],
            "kind": r["kind"],
            "ref": r["ref"],
            "type": r["type"],
            "content": r["content"],
            "detail": detail,
            "deprecated_at": r["deprecated_at"],
            "purged_at": r["purged_at"],
        })
    return result
