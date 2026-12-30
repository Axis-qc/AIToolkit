"""纯向量语义检索：把用户原始文本直接交给嵌入模型，与全库实体向量算余弦。

与 recall._vector_arm 的关系：

  * 同样自愈。发现指纹过期（正文在向量之后被改过）或缺向量，就地重算并写回，
    然后让这些实体参与本次检索。这一点与 _vector_arm 一致。
  * 默认不设阈值、不截断。调用方能拿到完整余弦排序，阈值只是可选参数。若默认
    就按线上阈值过滤，量到的会是阈值的效果，而不是模型本身的区分力——换嵌入
    模型时就没有干净基线可比。

自愈这一步是必需的，不是可选优化：早期版本只统计过期条数、把它们排除在计算外
（只读探针形态），后果是任何刚被改过正文的记忆会在语义检索里静默消失。实测
「知识图谱_检索引擎」与「知识图谱·语义检索改造 2026-09-26」两条因正文被更新
而被跳过，导致评测用例 desc-009（「记忆检索怎么老是找不到我真正要的东西」期望
「知识图谱_检索引擎」）在所有查询写法下都进不了前 200 名——那是一次假失败，
把模型的实际能力测低了。宁可让首次调用多花一次编码时间，也不能让记忆失效。

不经过切词、不经过字面匹配、不与其他臂融合：语义检索单独可用，才谈得上与
字面/融合链路做对照。

向量与指纹校验走 recall.get_vector_matrix 的进程内缓存（见那里的说明），
本模块只负责把查询编码、算余弦、补元信息、排序返回。
"""
from __future__ import annotations

import asyncio
import logging

from . import embedding as emb
from .db import _connect
from .graph_health import staleness_of
from .recall import get_vector_matrix

logger = logging.getLogger(__name__)


async def _load_meta(names: list[str]) -> dict[str, dict]:
    """按名字取命中行的元信息（type/importance/pinned 与过时判定所需时间列）。

    这三项不进向量缓存：importance 与 pinned 的写入路径不更新 updated_at，
    缓存化的时间戳校验发现不了它们的变化，缓进来就会用过期的重要度排序。
    时间列同理会滞后，所以与元信息一起现查。
    """
    if not names:
        return {}
    db = await _connect()
    placeholders = ",".join("?" for _ in names)
    cur = await db.execute(
        f"SELECT name, type, importance, pinned, stale_check, "
        f"verified_until, updated_at, created_at FROM entities "
        f"WHERE deprecated_at IS NULL AND name IN ({placeholders})",
        tuple(names),
    )
    return {r["name"]: dict(r) for r in await cur.fetchall()}


async def _load_scopes(names: list[str]) -> dict[str, tuple[str, str | None]]:
    """取候选实体的 scope 与 project_domain，供按项目域过滤（截断前）。"""
    if not names:
        return {}
    db = await _connect()
    out: dict[str, tuple[str, str | None]] = {}
    chunk = 500
    for start in range(0, len(names), chunk):
        part = names[start:start + chunk]
        placeholders = ",".join("?" for _ in part)
        cur = await db.execute(
            f"SELECT name, scope, project_domain FROM entities "
            f"WHERE deprecated_at IS NULL AND name IN ({placeholders})",
            tuple(part),
        )
        for r in await cur.fetchall():
            out[r["name"]] = (r["scope"] or "unknown", r["project_domain"])
    return out


def _scope_allowed(
    scope: str | None,
    domain: str | None,
    whitelist_domain: str,
    include_unknown: bool,
) -> bool:
    """项目域过滤口径：general 恒保留；unknown 看 include_unknown；
    project 只在 project_domain 与请求域一致时保留；其余取值一律不保留。"""
    scope = scope or "unknown"
    if scope == "general":
        return True
    if scope == "unknown":
        return bool(include_unknown)
    if scope == "project":
        return (domain or "").strip().lower() == whitelist_domain
    return False


async def semantic_search(
    query: str,
    top_k: int = 10,
    min_cosine: float = 0.0,
    with_diagnostics: bool = True,
    project_domain: str | None = None,
    include_unknown: bool = True,
) -> list[dict]:
    """语义检索：原始文本 → 全库余弦降序。

    query 不做任何预处理，直接进模型（模型自带 tokenizer）。
    min_cosine 默认 0.0 表示不过滤；线上三档为 0.45 / 0.52 / 0.60，
    需要复现线上行为时显式传入。

    project_domain 给出时只保留 general、include_unknown=True 时的 unknown、
    以及 project_domain 匹配的 project 实体；过滤在 top_k 截断之前完成。
    不传时行为与改动前完全一致。

    模型不可用时返回 [{"error": ..., "model_available": False}]，不返回空数组：
    空数组会被调用方误读成「确实没有相关记忆」，那正是要避免的静默降级。
    """
    if not query or not query.strip():
        return []

    if not await asyncio.to_thread(emb.is_available):
        reason = emb.last_error() or "embedding model unavailable"
        logger.warning("semantic_search unavailable: %s", reason)
        return [{"error": reason, "model_available": False}]

    query_vector = await asyncio.to_thread(emb.encode_one, query.strip())
    if not query_vector:
        reason = emb.last_error() or "查询编码失败"
        return [{"error": reason, "model_available": False}]

    cached = await get_vector_matrix()
    if cached is None:
        # numpy 缺失时缓存不可用。宁可如实报错，也不要静默返回空排序。
        reason = "numpy 不可用，向量矩阵缓存无法建立"
        logger.warning("semantic_search unavailable: %s", reason)
        return [{"error": reason, "model_available": False}]

    names: list[str] = cached["names"]
    scored = cached["scored"]
    failed = cached["failed"]

    if failed:
        logger.warning("semantic_search: %d 条自愈失败被跳过", failed)

    hits: list[tuple[str, float]] = []
    if names:
        sims = await asyncio.to_thread(emb.cosine_against_matrix, query_vector, cached["matrix"])
        if len(sims) != len(names):
            reason = f"余弦结果条数不符（{len(sims)}/{len(names)}）"
            logger.warning("semantic_search unavailable: %s", reason)
            return [{"error": reason, "model_available": False}]
        for name, sim in zip(names, sims):
            if sim >= min_cosine:
                hits.append((name, float(sim)))
        hits.sort(key=lambda item: item[1], reverse=True)

    # 过了余弦阈值的条数（过滤 scope 之前），filtered_out 仍只统计阈值挡掉的
    threshold_passed = len(hits)

    # 项目域过滤必须在 top_k 截断之前：否则排在前面的其它域实体把名额占掉，
    # 本该命中当前域的条目会被截掉。不传 project_domain 时不做任何额外查询。
    whitelist_domain: str | None = None
    filtered_by_scope = 0
    if project_domain is not None and project_domain.strip():
        whitelist_domain = project_domain.strip().lower()
        scopes = await _load_scopes([n for n, _s in hits])
        kept_hits: list[tuple[str, float]] = []
        for name, sim in hits:
            if name not in scopes:
                # 取域信息时实体已被并发软删除，后面取元信息也会跳过它
                continue
            scope, domain = scopes[name]
            if _scope_allowed(scope, domain, whitelist_domain, include_unknown):
                kept_hits.append((name, sim))
            else:
                filtered_by_scope += 1
        hits = kept_hits

    top = hits[: max(top_k, 0)]
    meta = await _load_meta([n for n, _s in top])

    results: list[dict] = []
    for rank, (name, sim) in enumerate(top, 1):
        row = meta.get(name)
        if row is None:
            # 取元信息时实体已被并发软删除：排序依据还在，但展示不出来，跳过
            continue
        entry: dict = {
            "entity": name,
            "type": row["type"],
            "importance": row["importance"],
            "pinned": bool(row["pinned"]),
            "cosine": round(sim, 4),
        }
        stale = staleness_of(row)
        if stale is not None:
            entry["stale"] = stale
        if with_diagnostics:
            entry["arms"] = {"vector": {"rank": rank, "cosine": round(sim, 4)}}
        results.append(entry)

    if with_diagnostics and results:
        vector_arm: dict = {
            "model": emb.MODEL_NAME,
            "dim": emb.EMBEDDING_DIM,
            "scored": scored,
            "refreshed": cached["healed"],
            "refresh_needed": cached["refresh_needed"],
            "refresh_failed": failed,
            "filtered_out": scored - threshold_passed,
            "min_cosine": min_cosine,
            "model_available": True,
            "last_error": None,
        }
        if whitelist_domain is not None:
            vector_arm["whitelist_domain"] = whitelist_domain
            vector_arm["include_unknown"] = bool(include_unknown)
            vector_arm["filtered_by_scope"] = filtered_by_scope
        results[0]["vector_arm"] = vector_arm
    return results
