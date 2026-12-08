"""实体向量的回填、自愈刷新与进程内矩阵缓存。

实体正文会被改名、合并、批量修改等多条路径改写，逐个挂更新点既容易漏，
也会碰既有写入语义。这里在 embedding 列里同时存内容指纹，比对不一致就重算。
semantic_search 与 weak_link 都从这里取指纹与刷新入口。

检索热路径原本每次请求都要全表读 embedding（JSON 文本）再逐行重算指纹：
3457 条实测读库 265ms、重算指纹 669ms，而真正必需的只有余弦 98ms 与查询编码
102ms。这 900 多毫秒买的是「任何刚被改过正文的记忆都不会在检索里静默消失」。
缓存把这份代价挪到变更发生时：矩阵常驻内存，写入口标脏，检索只付出一次
毫秒级的兜底校验（见 get_vector_matrix）。自愈语义一点没减，减的只是重复劳动。
"""
from __future__ import annotations

import asyncio
import json
import logging

from . import embedding as emb
from .db import _connect

logger = logging.getLogger(__name__)

# 回填的分块大小。每块独立「编码 → 写回 → commit」：整批只在末尾提交一次的话，
# 进程中途被杀会把已算好的向量全部丢掉，重启后待算量分毫未减，永远追不平。
REFRESH_CHUNK_SIZE = 64

# 按名字批量取行的分块大小，避开 SQLite 的绑定参数上限。
_NAME_QUERY_CHUNK = 500

# 自愈式刷新的互斥锁。自愈是「读全表 → 编码 → 写回」三步，并发触发会重复编码同一批文本。
_refresh_lock = asyncio.Lock()


def _fingerprint_of(row, id_to_name: dict | None = None) -> str:
    """算某一行的当前内容指纹。"""
    try:
        relations = json.loads(row["relations"] or "[]")
    except (json.JSONDecodeError, TypeError):
        relations = []
    try:
        keywords = json.loads(row["keywords"] or "[]")
    except (json.JSONDecodeError, TypeError):
        keywords = []
    return emb.content_fingerprint(
        row["name"], row["type"], row["content"] or "", relations,
        row["summary"] or "", keywords, id_to_name,
    )


def _id_name_map(rows) -> dict:
    """从一批实体行建 id→name 映射，供编码时把 relations 的 id 解析成名字。"""
    return {row["id"]: row["name"] for row in rows}


async def relation_name_map() -> dict:
    """全库 id→name 映射。只取两列，走 idx_entities_ver 覆盖索引。"""
    db = await _connect()
    cur = await db.execute(
        "SELECT id, name FROM entities WHERE deprecated_at IS NULL"
    )
    return _id_name_map(await cur.fetchall())


def _row_text_and_fp(row, id_to_name: dict | None = None) -> tuple[str, str]:
    """一次拼出编码文本与它的指纹。

    指纹就是文本的 SHA1，所以拼两遍纯属浪费——回填 3457 条要白拼 3457 次。
    """
    try:
        relations = json.loads(row["relations"] or "[]")
    except (json.JSONDecodeError, TypeError):
        relations = []
    try:
        keywords = json.loads(row["keywords"] or "[]")
    except (json.JSONDecodeError, TypeError):
        keywords = []
    text = emb.build_entity_text(
        row["name"], row["type"], row["content"] or "", relations,
        row["summary"] or "", keywords, id_to_name,
    )
    return text, emb.fingerprint_of_text(text)


def _parse_embedding_cell(cell: str | None):
    """解析 embedding 列。返回 (向量, 指纹)，任一缺失即为 None。

    新格式是 {"v": [...], "f": "指纹"}；兼容纯数组的旧格式（无指纹，
    视为必然过期，会被重算一次后写成新格式）。
    """
    if not cell:
        return None, None
    try:
        data = json.loads(cell)
    except (json.JSONDecodeError, TypeError):
        return None, None

    if isinstance(data, dict):
        vector = data.get("v")
        fingerprint = data.get("f")
        if isinstance(vector, list) and len(vector) == emb.EMBEDDING_DIM:
            try:
                return [float(x) for x in vector], (fingerprint if isinstance(fingerprint, str) else None)
            except (TypeError, ValueError):
                return None, None
        return None, None

    if isinstance(data, list):
        if len(data) == emb.EMBEDDING_DIM:
            try:
                return [float(x) for x in data], None
            except (TypeError, ValueError):
                return None, None
    return None, None


def _serialize_cell(vector: list[float], fingerprint: str) -> str:
    """打包成 embedding 列的存储格式。"""
    return json.dumps(
        {"v": [round(float(x), 6) for x in vector], "f": fingerprint},
        separators=(",", ":"),
    )


async def _load_all_entities():
    """取出所有活跃实体的向量相关字段。"""
    db = await _connect()
    cur = await db.execute(
        "SELECT id, name, type, content, summary, keywords, relations, importance, pinned, "
        "updated_at, embedding FROM entities WHERE deprecated_at IS NULL"
    )
    return await cur.fetchall()


async def _load_entities_by_names(names: list[str]):
    """按名字取活跃实体的向量相关字段。分块规避绑定参数上限。"""
    if not names:
        return []
    db = await _connect()
    rows = []
    for start in range(0, len(names), _NAME_QUERY_CHUNK):
        chunk = names[start:start + _NAME_QUERY_CHUNK]
        placeholders = ",".join("?" for _ in chunk)
        cur = await db.execute(
            "SELECT id, name, type, content, summary, keywords, relations, importance, pinned, "
            f"updated_at, embedding FROM entities WHERE deprecated_at IS NULL "
            f"AND name IN ({placeholders})",
            tuple(chunk),
        )
        rows.extend(await cur.fetchall())
    return rows


async def _encode_and_store(pending: list[tuple[str, str, str]]) -> dict:
    """把 (name, 指纹, 文本) 分批编码并写回。

    调用方负责串行化（_refresh_lock 或 _cache_lock），这里不再加锁。
    """
    out: dict = {"vectors": {}, "failed": 0, "skipped": 0, "error": None}
    if not pending:
        return out

    db = await _connect()
    for start in range(0, len(pending), REFRESH_CHUNK_SIZE):
        chunk = pending[start:start + REFRESH_CHUNK_SIZE]
        chunk_texts = [text for _n, _f, text in chunk]
        vectors = await asyncio.to_thread(emb.encode_texts, chunk_texts)
        if not vectors:
            # 模型不可用要说清楚，不能报成 failed:0 让调用方以为一切正常
            out["error"] = emb.last_error() or "embedding model unavailable"
            out["failed"] += len(pending) - start
            logger.warning("backfill stopped: %s", out["error"])
            break
        if len(vectors) != len(chunk):
            # 条数对不上说明这一批编码结果不可信，宁可整批算失败也不能错位写回
            out["failed"] += len(chunk)
            logger.warning(
                "backfill chunk size mismatch: got %d want %d", len(vectors), len(chunk)
            )
            continue

        for (name, fingerprint, _text), vector in zip(chunk, vectors):
            if not vector:
                out["failed"] += 1
                continue
            if not any(vector):
                # 全零向量说明文本为空得连 name 都没有，存了也没用
                out["skipped"] += 1
                continue
            cur = await db.execute(
                "UPDATE entities SET embedding=? WHERE name=?",
                (_serialize_cell(vector, fingerprint), name),
            )
            # 只按实际影响行数计数：命中 0 行（例如实体在读取后被并发改名或作废）
            # 不能算作已更新，否则统计会谎报成功，掩盖真实失败。
            if cur.rowcount > 0:
                out["vectors"][name] = [float(x) for x in vector]
            else:
                out["failed"] += 1
        await db.commit()
    return out


async def _heal_rows(rows, id_to_name: dict | None = None) -> dict:
    """对一批行做指纹校验并自愈，返回向量、时间戳与统计。

    指纹不符或缺向量的就地重编码并写回，符合的直接复用库里已存的向量；
    因此重复调用是廉价的。返回的 vectors 覆盖所有成功取到向量的行。

    id_to_name 由调用方传入（它手里的 rows 已含 id 与 name）；不传时才自己查，
    避免每次增量刷新都白读一遍全表。
    """
    vectors: dict[str, list[float]] = {}
    stamps: dict[str, str] = {}
    pending: list[tuple[str, str, str]] = []

    # relations 的引用是 id，编码前要换成名字。指向已删实体的 id 解析不到，
    # 那类条目本就不该进编码。
    if id_to_name is None:
        id_to_name = await relation_name_map()

    for row in rows:
        name = row["name"]
        stamps[name] = row["updated_at"] or ""
        text, fingerprint = _row_text_and_fp(row, id_to_name)
        vector, stored_fp = _parse_embedding_cell(row["embedding"])
        if vector is not None and stored_fp == fingerprint:
            vectors[name] = vector
            continue
        pending.append((name, fingerprint, text))

    enc = await _encode_and_store(pending)
    vectors.update(enc["vectors"])
    return {
        "vectors": vectors,
        "stamps": stamps,
        "refresh_needed": len(pending),
        "healed": len(enc["vectors"]),
        "failed": enc["failed"],
        "skipped_empty": enc["skipped"],
        "error": enc["error"],
    }


async def refresh_embeddings(names: list[str] | None = None) -> dict:
    """回填/刷新向量。

    names 为空则处理全部活跃实体。只对「指纹不一致或缺失」的实体重算，
    因此重复调用是廉价的。返回统计信息。
    """
    async with _refresh_lock:
        try:
            return await _refresh_embeddings_locked(names)
        finally:
            # 向量变了，缓存里的那一份必须跟着作废。names 给定时只作废这几条，
            # 但库里也可能有别的变动，所以保守起来让下次检索重建。
            invalidate_vectors(None)


async def _refresh_embeddings_locked(names: list[str] | None = None) -> dict:
    rows = await _load_all_entities()
    # 全表已读，映射直接建；names 过滤后仍用这份完整映射
    id_to_name = _id_name_map(rows)
    if names is not None:
        wanted = set(names)
        rows = [r for r in rows if r["name"] in wanted]

    heal = await _heal_rows(rows, id_to_name)
    result = {
        "checked": len(rows),
        "updated": heal["healed"],
        "failed": heal["failed"],
        "skipped_empty": heal["skipped_empty"],
    }
    if heal["error"]:
        result["available"] = False
        result["error"] = heal["error"]
    return result


async def backfill(verbose: bool = True) -> dict:
    """全量回填向量。供 CLI 与测试调用。"""
    result = await refresh_embeddings(None)
    if verbose:
        logger.info("backfill result: %s", result)
    return result


# ── 进程内向量矩阵缓存 ─────────────────────────────────
# 检索一次只要两样东西：一条与全库逐行比对的余弦、以及命中行的元信息。
# 余弦要的是 (names, matrix)，元信息（type/importance/pinned）不参与编码、
# 且 importance 与 pinned 的写入不更新 updated_at，所以元信息不进缓存，
# 取到 top_k 之后再用一条小查询补——否则会读到过期的排序依据。

_cache_names: list[str] = []
_cache_matrix = None            # np.ndarray, (n, EMBEDDING_DIM) float32
_cache_stamps: dict[str, str] = {}
_cache_lock = asyncio.Lock()
_pending: set[str] = set()      # 写入口标脏但还没同步进缓存的实体名
_full_rebuild = False           # 变更范围定位不到时的降级标记

_np_state = {"checked": False, "module": None}


def _numpy():
    """取 numpy。缺失时缓存整体降级（调用方回落到如实报错，不做半套）。"""
    if not _np_state["checked"]:
        _np_state["checked"] = True
        try:
            import numpy as np
            _np_state["module"] = np
        except ImportError:
            logger.warning("numpy 不可用，向量缓存停用")
            _np_state["module"] = None
    return _np_state["module"]


def invalidate_vectors(names=None) -> None:
    """写入口标脏。O(1)，不触发任何重建。

    names 给定时只记下这几个名字，下次检索定向刷新它们；names=None 表示
    变更范围定位不到（如整表迁移），下次检索全量重建。
    """
    global _full_rebuild
    if names is None:
        _full_rebuild = True
        return
    _pending.update(names)


async def _read_stamps() -> dict[str, str]:
    """读全表 (name, updated_at)。走 idx_entities_ver 覆盖索引，约 2ms。

    这个查询是缓存之外的兜底：进程内标脏只能覆盖本进程的写入，
    直接改库、清理任务物理删行这类动作只能靠它发现。
    """
    db = await _connect()
    cur = await db.execute(
        "SELECT name, updated_at FROM entities WHERE deprecated_at IS NULL"
    )
    return {r["name"]: (r["updated_at"] or "") for r in await cur.fetchall()}


def _to_matrix(np, vectors: list[list[float]]):
    if not vectors:
        return np.empty((0, emb.EMBEDDING_DIM), dtype=np.float32)
    return np.asarray(vectors, dtype=np.float32)


async def _rebuild(names: list[str] | None = None) -> dict:
    """重建缓存。names=None 全量重建，否则只刷新这些名字并增量合并。

    编码与写回走 _refresh_lock：那条路径与 refresh_embeddings 共用，
    并发触发会重复编码同一批文本。锁序固定为 _cache_lock → _refresh_lock，
    refresh_embeddings 只拿后者、从不拿前者，因此不会成环。
    """
    global _cache_names, _cache_matrix, _cache_stamps
    np = _numpy()
    if np is None:
        return {"healed": 0, "refresh_needed": 0, "failed": 0}

    if names is None:
        async with _refresh_lock:
            rows = await _load_all_entities()
            # 全量路径：rows 就是全库活跃实体，映射直接从中建，不必再查一次
            heal = await _heal_rows(rows, _id_name_map(rows))
        order = [r["name"] for r in rows if r["name"] in heal["vectors"]]
        _cache_names = order
        _cache_matrix = _to_matrix(np, [heal["vectors"][n] for n in order])
        _cache_stamps = {n: heal["stamps"][n] for n in order}
        return heal

    async with _refresh_lock:
        rows = await _load_entities_by_names(list(names))
        # 增量路径只读到这几条，映射不全，单独查一次 id→name（两列，约 2ms）
        heal = await _heal_rows(rows, await relation_name_map())
    added = [r["name"] for r in rows if r["name"] in heal["vectors"]]
    touched = set(names) | set(added)

    old_index = {n: i for i, n in enumerate(_cache_names)}
    keep = [n for n in _cache_names if n not in touched]
    if keep and _cache_matrix is not None:
        keep_rows = _cache_matrix[np.array([old_index[n] for n in keep], dtype=np.int64)]
    else:
        keep_rows = np.empty((0, emb.EMBEDDING_DIM), dtype=np.float32)
    add_rows = _to_matrix(np, [heal["vectors"][n] for n in added])

    _cache_names = keep + added
    _cache_matrix = (
        np.vstack([keep_rows, add_rows])
        if len(keep) + len(added)
        else np.empty((0, emb.EMBEDDING_DIM), dtype=np.float32)
    )
    _cache_stamps = {n: s for n, s in _cache_stamps.items() if n not in touched}
    _cache_stamps.update({n: heal["stamps"][n] for n in added})
    return heal


async def get_vector_matrix() -> dict | None:
    """取全库向量矩阵（进程内缓存，指纹自愈）。

    返回 {"names", "matrix", "scored", "healed", "refresh_needed", "failed"}；
    numpy 不可用返回 None，调用方据此如实上报而不是静默返回空结果。
    """
    global _pending, _full_rebuild, _cache_matrix
    np = _numpy()
    if np is None:
        return None

    async with _cache_lock:
        healed = need = failed = 0
        if _cache_matrix is None or _full_rebuild:
            _full_rebuild = False
            _pending = set()
            heal = await _rebuild(None)
        else:
            stamps = await _read_stamps()
            changed = {n for n, s in stamps.items() if _cache_stamps.get(n) != s}
            changed |= {n for n in _cache_stamps if n not in stamps}
            changed |= _pending
            _pending = set()
            heal = await _rebuild(list(changed)) if changed else None
        if heal is not None:
            healed, need, failed = heal["healed"], heal["refresh_needed"], heal["failed"]

        return {
            "names": list(_cache_names),
            "matrix": _cache_matrix,
            "scored": len(_cache_names),
            "healed": healed,
            "refresh_needed": need,
            "failed": failed,
        }


if __name__ == "__main__":
    # 用法：python -m app.core.recall [--check]
    # --check 只统计覆盖率，不回填
    import sys

    from .db import close, init_db

    async def _main() -> None:
        await init_db()
        try:
            if "--check" in sys.argv:
                rows = await _load_all_entities()
                id_to_name = _id_name_map(rows)
                total = len(rows)
                fresh = 0
                stale = 0
                empty = 0
                for row in rows:
                    _vector, stored_fp = _parse_embedding_cell(row["embedding"])
                    if _vector is None:
                        empty += 1
                    elif stored_fp == _fingerprint_of(row, id_to_name):
                        fresh += 1
                    else:
                        stale += 1
                print(f"total={total} fresh={fresh} stale={stale} missing={empty}")
            else:
                print(await backfill())
        finally:
            # aiosqlite 的连接带后台线程，不关会让进程一直不退出
            await close()

    asyncio.run(_main())
