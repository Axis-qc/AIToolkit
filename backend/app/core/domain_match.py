"""项目域匹配：用实体的 match_keywords 给文本按受控项目域计分。

只扫描 scope='project' 且 project_domain 非空的活跃实体；同一关键词出现在多个
项目域时视为歧义，不参与任何域计分。纯 ASCII 关键词按标识符词边界匹配，含中文
的关键词按子串匹配，大小写不敏感。

匹配走 Aho-Corasick 自动机：所有非歧义关键词（casefold 归一化后）建成一棵 trie，
热调用只扫一遍文本。纯 ASCII 关键词在命中处再检查首尾边界（开始/结束若为
[A-Za-z0-9_]，要求前后不在该字符集内）；非 ASCII 关键词不做边界检查，等价于
子串。歧义关键词在建索引时剔除。

索引在进程内缓存，按（连接身份、data_version、total_changes、轻量签名）判定是否
重建；没有写入时重复调用不再扫表。
"""
from __future__ import annotations

from collections import deque
import json

from .config import settings
from .db import _connect

# 词边界字符集与旧实现的正则 [A-Za-z0-9_] 严格一致（只认 ASCII）。
_WORD_CHARS = frozenset(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
)

_cache: dict = {"key": None, "index": None}


def invalidate_domain_index() -> None:
    """丢弃进程内索引缓存（测试或外部直改库后可调用）。"""
    _cache["key"] = None
    _cache["index"] = None


def _configured_domains() -> list[str]:
    return [d.strip().lower() for d in settings.project_domains_list if d.strip()]


async def _signature(db) -> tuple:
    """轻量签名：只覆盖项目域实体，用于判断缓存索引是否需要重建。"""
    cur = await db.execute(
        "SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS m, "
        "COALESCE(SUM(LENGTH(match_keywords)), 0) AS l "
        "FROM entities WHERE deprecated_at IS NULL "
        "AND scope='project' AND project_domain IS NOT NULL"
    )
    row = await cur.fetchone()
    return (row["c"], row["m"], row["l"])


def _build_automaton(patterns: list[tuple[str, str, str]]) -> dict:
    """把 (norm_keyword, domain, display) 建成 Aho-Corasick 自动机。

    每个节点：children（字符→子节点）、fail（失配跳转）、terminal（该节点结尾的
    模式 id，唯一；同串关键词已在归一化阶段合并）、out_link（沿 fail 链最近的
    终止节点，供扫描时枚举后缀模式）。meta[pid] 存 (domain, display, 长度,
    前缀边界, 后缀边界)。
    """
    children: list[dict[str, int]] = [{}]
    fail: list[int] = [0]
    terminal: list[int] = [-1]
    out_link: list[int] = [-1]
    meta: list[tuple[str, str, int, bool, bool]] = []

    for norm, domain, display in patterns:
        if not norm:
            continue
        pid = len(meta)
        if norm.isascii():
            prefix_boundary = norm[0] in _WORD_CHARS
            suffix_boundary = norm[-1] in _WORD_CHARS
        else:
            prefix_boundary = False
            suffix_boundary = False
        meta.append((domain, display, len(norm), prefix_boundary, suffix_boundary))
        node = 0
        for ch in norm:
            nxt = children[node].get(ch)
            if nxt is None:
                nxt = len(children)
                children[node][ch] = nxt
                children.append({})
                fail.append(0)
                terminal.append(-1)
                out_link.append(-1)
            node = nxt
        terminal[node] = pid

    # BFS 建 fail 与 out_link
    queue = deque()
    for child in children[0].values():
        queue.append(child)
    while queue:
        r = queue.popleft()
        for ch, u in children[r].items():
            f = fail[r]
            while f and ch not in children[f]:
                f = fail[f]
            nf = children[f].get(ch, 0)
            fail[u] = nf
            out_link[u] = nf if terminal[nf] != -1 else out_link[nf]
            queue.append(u)

    return {
        "children": children,
        "fail": fail,
        "terminal": terminal,
        "out_link": out_link,
        "meta": meta,
    }


def _scan_text(automaton: dict, text_norm: str) -> set[int]:
    """单次扫描文本，返回命中的模式 id 集合（已过边界检查）。"""
    children = automaton["children"]
    fail = automaton["fail"]
    terminal = automaton["terminal"]
    out_link = automaton["out_link"]
    meta = automaton["meta"]
    word_chars = _WORD_CHARS
    n = len(text_norm)
    hits: set[int] = set()
    state = 0

    for i, ch in enumerate(text_norm):
        kids = children[state]
        while state and ch not in kids:
            state = fail[state]
            kids = children[state]
        state = kids.get(ch, 0)
        if terminal[state] == -1 and out_link[state] == -1:
            continue
        node = state
        while node != -1:
            pid = terminal[node]
            if pid != -1:
                _domain, _display, plen, prefix_b, suffix_b = meta[pid]
                ok = True
                if prefix_b and i + 1 != plen and text_norm[i - plen] in word_chars:
                    ok = False
                if ok and suffix_b and i + 1 != n and text_norm[i + 1] in word_chars:
                    ok = False
                if ok:
                    hits.add(pid)
            node = out_link[node]
    return hits


async def _build_index(db) -> dict:
    domains = _configured_domains()
    allowed = set(domains)
    cur = await db.execute(
        "SELECT name, project_domain, match_keywords FROM entities "
        "WHERE deprecated_at IS NULL AND scope='project' "
        "AND project_domain IS NOT NULL ORDER BY name"
    )
    keyword_domains: dict[str, set[str]] = {}
    keyword_display: dict[str, str] = {}
    for row in await cur.fetchall():
        domain = (row["project_domain"] or "").strip().lower()
        if domain not in allowed:
            continue
        try:
            keywords = json.loads(row["match_keywords"] or "[]")
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(keywords, list):
            continue
        for raw in keywords:
            if not isinstance(raw, str):
                continue
            norm = raw.strip().casefold()
            if not norm:
                continue
            keyword_domains.setdefault(norm, set()).add(domain)
            keyword_display.setdefault(norm, raw.strip())

    patterns: list[tuple[str, str, str]] = []
    ambiguous: list[str] = []
    for norm, domains_found in keyword_domains.items():
        if len(domains_found) != 1:
            # 同一关键词出现在多个项目域：歧义，不参与任何域计分
            ambiguous.append(norm)
            continue
        domain = next(iter(domains_found))
        patterns.append((norm, domain, keyword_display[norm]))
    ambiguous.sort()

    automaton = _build_automaton(patterns)
    return {
        "domains": domains,
        "ambiguous": ambiguous,
        "meta": automaton["meta"],
        **{k: v for k, v in automaton.items() if k != "meta"},
    }


async def score_project_domains(text: str) -> dict:
    """按 match_keywords 给文本打分。

    返回 {"counts": {domain: 命中关键词数}, "matched": {domain: [命中关键词]}}，
    counts 与 matched 始终包含全部受控项目域（未命中为 0 / []）。
    """
    domains = _configured_domains()
    counts = {domain: 0 for domain in domains}
    matched: dict[str, list[str]] = {domain: [] for domain in domains}
    if not isinstance(text, str) or not text.strip():
        return {"counts": counts, "matched": matched}

    db = await _connect()
    try:
        data_version = (await (await db.execute("PRAGMA data_version")).fetchone())[0]
    except Exception:
        data_version = None
    signature = await _signature(db)
    cache_key = (id(db), data_version, db.total_changes, signature)
    index = _cache["index"]
    if _cache["key"] != cache_key or index is None or index["domains"] != domains:
        index = await _build_index(db)
        _cache["index"] = index
        _cache["key"] = cache_key

    text_norm = text.casefold()
    hits = _scan_text(index, text_norm)
    meta = index["meta"]
    for pid in hits:
        domain, display, _plen, _pb, _sb = meta[pid]
        if domain in matched:
            matched[domain].append(display)
    for domain in domains:
        matched[domain] = sorted(set(matched[domain]), key=lambda s: s.casefold())
        counts[domain] = len(matched[domain])
    return {"counts": counts, "matched": matched}
