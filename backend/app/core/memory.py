# 知识图谱业务编排层：协调检索、CRUD 操作，返回原始数据
from . import graph
from .config import settings

# keywords 的受控上限。自由文本的关键词会重演关系类型碎片化（现存 230+ 种写法），
# 所以写入时就卡死条数与单条长度，超了报错而不是静默截断——截断会让写入方
# 以为写成功了，实际别名丢了，检索自然搜不到。
KEYWORDS_MAX_COUNT = 8
KEYWORDS_MAX_CHARS = 24

# 实体适用范围的三档取值；match_keywords 的条数/长度上限与受控项目域读配置，
# 不在代码里写死。
SCOPE_VALUES = ("general", "project", "unknown")


def _check_keywords(keywords) -> list[str] | None:
    """校验并归一化 keywords。返回 None 表示调用方没给这一层。"""
    if keywords is None:
        return None
    if not isinstance(keywords, (list, tuple)):
        raise ValueError("keywords 必须是字符串数组")
    cleaned: list[str] = []
    for item in keywords:
        text = str(item).strip()
        if not text:
            continue
        if len(text) > KEYWORDS_MAX_CHARS:
            raise ValueError(
                f"关键词「{text}」超过 {KEYWORDS_MAX_CHARS} 字上限；"
                f"关键词是别名与口语说法，不是句子，换更短的说法或写进正文"
            )
        cleaned.append(text)
    if len(cleaned) > KEYWORDS_MAX_COUNT:
        raise ValueError(
            f"关键词最多 {KEYWORDS_MAX_COUNT} 个（给了 {len(cleaned)} 个）；"
            f"多出来的说法请写进正文，别名过多会把该实体在无关查询里也拉高分"
        )
    return cleaned


def _check_match_keywords(match_keywords) -> list[str] | None:
    """校验并归一化 match_keywords（项目域计分用的匹配词）。

    None 表示调用方没给该字段；超条数/超长/不足下限/非字符串一律报错，
    不静默截断或丢弃，否则写入方以为写成功了、实际匹配词没落库。
    """
    if match_keywords is None:
        return None
    if not isinstance(match_keywords, (list, tuple)):
        raise ValueError("match_keywords 必须是字符串数组")
    max_count = settings.match_keywords_max_count
    max_chars = settings.match_keywords_max_chars
    min_chars = settings.match_keywords_min_chars
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in match_keywords:
        if not isinstance(item, str):
            raise ValueError(
                f"match_keywords 的每一项都必须是字符串（收到 {type(item).__name__}）"
            )
        text = item.strip()
        if not text:
            continue
        if len(text) < min_chars:
            raise ValueError(
                f"匹配关键词「{text}」不足 {min_chars} 个字；"
                f"过短的词容易误命中，换更完整的说法或删掉这一项"
            )
        if len(text) > max_chars:
            raise ValueError(
                f"匹配关键词「{text}」超过 {max_chars} 字上限；"
                f"匹配词是短词不是句子，换更短的说法或写进正文"
            )
        key = text.casefold()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(text)
    if len(cleaned) > max_count:
        raise ValueError(
            f"匹配关键词最多 {max_count} 个（给了 {len(cleaned)} 个）；"
            f"多出来的词请写进正文，匹配词过多会让该实体在无关文本里也命中"
        )
    return cleaned


def _controlled_domains() -> list[str]:
    """受控项目域列表（配置解析后统一小写）。"""
    return [d.strip().lower() for d in settings.project_domains_list if d.strip()]


def _resolve_scope_fields(scope, project_domain, existing: dict | None) -> tuple[str, str | None]:
    """合并并校验 scope / project_domain，返回可直接落库的 (scope, project_domain)。

    传 None 表示没给、保留旧值（新实体取默认 unknown / NULL）。不变量：
    scope=project 必须有受控列表内的 project_domain；general/unknown 必须为空。
    从 project 改成 general/unknown 而没显式给 domain 时，旧 domain 随 scope 清空。
    """
    if scope is not None:
        if not isinstance(scope, str) or scope not in SCOPE_VALUES:
            raise ValueError(
                f"scope 只能是 general / project / unknown（收到 {scope!r}）"
            )
    old_scope = (existing or {}).get("scope") or "unknown"
    old_domain = (existing or {}).get("project_domain")
    eff_scope = scope if scope is not None else old_scope
    if project_domain is None:
        eff_domain = old_domain
    elif not isinstance(project_domain, str):
        raise ValueError("project_domain 必须是字符串")
    else:
        eff_domain = project_domain.strip().lower() or None
    domains = _controlled_domains()
    if eff_scope == "project":
        if not eff_domain:
            raise ValueError("scope=project 时必须同时给出 project_domain")
        if eff_domain not in domains:
            raise ValueError(
                f"project_domain「{eff_domain}」不在受控项目域里；可选：{', '.join(domains)}"
            )
    elif eff_domain is not None:
        if project_domain is not None:
            raise ValueError(
                f"scope={eff_scope} 时 project_domain 必须为空（收到「{eff_domain}」）"
            )
        eff_domain = None
    return eff_scope, eff_domain


async def semantic_search(
    query: str,
    top_k: int = 10,
    min_cosine: float = 0.0,
    with_diagnostics: bool = True,
    project_domain: str | None = None,
    include_unknown: bool = True,
) -> list[dict]:
    """语义检索：把用户原始文本交给嵌入模型，返回全库余弦降序结果。

    默认不设阈值、不截断，便于查看完整排序；min_cosine 传 0.45/0.52/0.60
    可复现线上注入通道的三个档位。
    project_domain 给出时按实体 scope 过滤（在 top_k 截断之前完成）：
    保留 general、include_unknown=true 时的 unknown、以及项目域匹配的 project。
    """
    return await graph.semantic_search(
        query, top_k=top_k, min_cosine=min_cosine, with_diagnostics=with_diagnostics,
        project_domain=project_domain, include_unknown=include_unknown,
    )


async def score_project_domains(text: str) -> dict:
    """按实体 match_keywords 给文本按受控项目域计分。

    返回 {"counts": {全部受控域: 命中关键词数}, "matched": {全部受控域: [命中关键词]}}。
    只扫描 scope=project 且带 project_domain 的活跃实体；同一关键词出现在多个项目域
    视为歧义不参与计分；ASCII/标识符按词边界、中文按子串，大小写不敏感。
    """
    return await graph.score_project_domains(text)


async def list_pinned() -> list[dict]:
    """列出所有固定（pinned）注入的实体，按重要度降序，含完整字段。"""
    return await graph.get_pinned_entities()


async def backfill_embeddings() -> dict:
    """回填实体向量。指纹未变的实体会被跳过，可重复调用。"""
    return await graph.backfill()


async def weak_links(
    top_k: int | None = None,
    min_cosine: float | None = None,
    auto_cosine: float | None = None,
    degree_cap: int | None = None,
    full: bool = False,
) -> dict:
    """弱关联候选干跑：用实体向量补「相关」类无向弱关系，不写库。

    返回阈值扫描表、推荐档统计、hub 清单与三份清单样本；完整清单落在
    backend/data/weak_link_report.json。传 full=True 直接拿全量清单。
    """
    return await graph.weak_links(
        top_k=top_k, min_cosine=min_cosine,
        auto_cosine=auto_cosine, degree_cap=degree_cap, full=full,
    )


async def get_entity(name: str) -> dict | None:
    """精准匹配读取单个实体的完整字段。"""
    return await graph.get_entity_detail(name)


async def get_entities(names: list[str]) -> dict:
    """批量读取实体完整字段（含 content 与时间戳）。

    替代逐条 get_entity：641 个实体判断过时不必再调几百次。
    返回 found 与 missing 两份，缺失的名字明确列出，不静默跳过。
    """
    if not names:
        return {"found": [], "missing": [], "found_count": 0, "missing_count": 0, "requested_count": 0}
    ordered = list(dict.fromkeys(names))
    found = await graph.get_entities_by_names(names)
    found_names = {e["name"] for e in found}
    missing = [n for n in ordered if n not in found_names]
    return {
        "requested_count": len(ordered),
        "found": found,
        "found_count": len(found),
        "missing": missing,
        "missing_count": len(missing),
    }


async def list_entities(
    offset: int = 0,
    limit: int = 100,
    entity_type: str | None = None,
    include_content: bool = True,
) -> dict:
    """分页列出实体，默认带 content，用于分批判断过时。"""
    return await graph.list_entities_paged(
        offset=offset, limit=limit, entity_type=entity_type, include_content=include_content
    )


async def health(
    checks: list[str] | None = None,
) -> dict:
    """图谱体检：一次返回重复候选、过时台账、类型碎片、悬空关系、lint 违规。

    checks 为空则全查，可选 duplicates / stale / types / dangling / lint。
    只读，不改任何数据。
    """
    return await graph.health_check(checks)


async def mark_verified(
    names: list[str],
    verified_until: str | None = None,
    stale_marked_at: str | None = None,
    clear: bool = False,
) -> str:
    """批量写入或清除实体的过时标注（结构化字段，不写正文）。

    标注落在 stale_marked_at / verified_until 两列，
    体检和清理都直接查字段，不再靠 content 里写【待验证】再文本匹配。
    clear=True 表示核实无误，去掉标注。
    """
    if not names:
        return "错误：names 为空"
    applied: list[str] = []
    missing: list[str] = []
    for name in dict.fromkeys(names):
        ok = await graph.set_stale_mark(
            name,
            stale_marked_at=stale_marked_at,
            verified_until=verified_until,
            clear=clear,
        )
        if ok:
            applied.append(name)
        else:
            missing.append(name)
    action = "清除过时标注" if clear else "写入过时标注"
    parts = [f"已对 {len(applied)} 个实体{action}"]
    if missing:
        parts.append(f"未找到 {len(missing)} 个：{'、'.join(missing[:10])}")
    return "；".join(parts)


async def batch_update(
    names: list[str],
    new_type: str | None = None,
    importance: int | None = None,
    stale_marked_at: str | None = None,
    verified_until: str | None = None,
    clear_stale: bool = False,
    soft_delete: bool = False,
) -> str:
    """批量修改实体：重设类型 / 打标注 / 设重要度 / 软删除。

    整理天生是批量的，一次处理一批目标，替代逐条 update_memory。
    """
    if not names:
        return "错误：names 为空"
    if not any([new_type, importance is not None, stale_marked_at, verified_until, clear_stale, soft_delete]):
        return "错误：没有指定任何要修改的字段"
    result = await graph.batch_update_entities(
        names,
        new_type=new_type,
        importance=importance,
        stale_marked_at=stale_marked_at,
        verified_until=verified_until,
        clear_stale=clear_stale,
        soft_delete=soft_delete,
    )
    actions = []
    if new_type:
        actions.append(f"类型改为 {new_type}")
    if importance is not None:
        actions.append(f"重要度改为 {importance}")
    if clear_stale:
        actions.append("清除过时标注")
    elif stale_marked_at or verified_until:
        actions.append("写入过时标注")
    if soft_delete:
        actions.append("软删除")
    parts = [f"已对 {result['applied_count']} 个实体执行：{'、'.join(actions)}"]
    if result["missing"]:
        parts.append(f"未找到 {result['missing_count']} 个：{'、'.join(result['missing'][:10])}")
    return "；".join(parts)


async def list_tombstones(kind: str | None = None, limit: int = 200) -> str:
    """列出已过保留窗口、被物理删除的内容（墓地）。"""
    items = await graph.list_tombstones(kind=kind, limit=limit)
    if not items:
        return "墓地为空（还没有内容被清理，或本次清理未含任何到期条目）"
    lines = [f"已清理内容 {len(items)} 条（保留窗口 {graph.retention_hours()} 小时）"]
    for it in items:
        if it["kind"] == "entity":
            lines.append(f"- [实体/{it['type']}] {it['ref']}（作废于 {it['deprecated_at']}，清理于 {it['purged_at']}）")
        elif it["kind"] == "fact":
            lines.append(f"- [事实/{it['type']}] #{it['ref']} {it['content'][:60]}（清理于 {it['purged_at']}）")
        else:
            detail = it["detail"]
            lines.append(f"- [关系] {detail.get('from')} → {detail.get('to')}（{detail.get('rel_type')}）")
    return "\n".join(lines)


async def save(
    nodes: list[dict],
    facts: list[dict] | None = None,
    conv_id: str | None = None,
    importance: int | None = None,
    pinned: bool | None = None,
    is_root: bool | None = None,
):
    """保存到图谱。nodes 中可含 content/relations（新格式）。
    relations 必须嵌入到对应 node 的 relations 字段，不再接受顶层 relations 参数。

    summary/keywords 是检索专用层：summary 不给值时，新实体自动取正文首段，
    已有实体保留原摘要（人工调过的摘要不会被重写正文冲掉，代价是正文大改后
    摘要可能滞后，需要显式传 summary 或走 update_memory 更新）。
    正文（content）只做命中后的阅读原料，不参与向量编码。

    节点可带 match_keywords / scope / project_domain：条数、长度、取值与
    scope 和 project_domain 的搭配在这里校验；不传（None）的字段保留旧值，
    新实体默认 match_keywords=[]、scope=unknown、project_domain=NULL。
    """
    for node in nodes:
        name = node["name"]
        ntype = node["type"]
        content = node.get("content", "")
        summary = node.get("summary")
        rels = node.get("relations", None)
        props = node.get("properties", None)
        keywords = _check_keywords(node.get("keywords"))
        match_keywords = _check_match_keywords(node.get("match_keywords"))
        scope = node.get("scope")
        project_domain = node.get("project_domain")
        if scope is not None or project_domain is not None:
            existing = await graph.get_entity_detail(name)
            scope, project_domain = _resolve_scope_fields(scope, project_domain, existing)
        node_is_root = node.get("is_root", is_root)
        effective_root = bool(node_is_root) if node_is_root is not None else False
        # 节点级 importance 优先于顶层统一值：一次 save 里给不同实体定不同重要度是
        # 常规需求，而顶层参数只能一刀切。给了值就不再走 +1 自增——
        # 显式指定的重要度不该被同一次调用悄悄改掉。
        node_importance = node.get("importance")
        if node_importance is None:
            node_importance = importance
        await graph.upsert_entity(
            name, ntype, content=content, relations=rels, props=props,
            is_root=effective_root, summary=summary, keywords=keywords,
            stale_check=node.get("stale_check"),
            match_keywords=match_keywords, scope=scope, project_domain=project_domain,
        )
        if effective_root:
            await graph.set_root(name, True)
        if node_importance is not None:
            await graph.set_importance(name, node_importance)
        else:
            await graph.bump_importance(name)
        if pinned is not None:
            await graph.set_pinned(name, pinned)

    if facts:
        for fact in facts:
            await graph.create_fact(
                content=fact["content"],
                ftype=fact.get("type", "fact"),
                about_entities=fact.get("about_entities", []),
            )

    if conv_id:
        for node in nodes:
            await graph.add_mention(conv_id, node["name"])

    return "已写入图谱"




async def delete_memory(target_type: str, target: str, rel_type: str | None = None) -> str:
    """软删除图谱中的记忆（标记 deprecated_at，24h 后自动清理）。"""
    if target_type == "entity":
        ok = await graph.soft_delete_entity(target)
        if ok:
            return f"已标记实体「{target}」为作废，24 小时后自动清理，期间可恢复"
        return f"未找到实体「{target}」"
    elif target_type == "fact":
        try:
            fact_id = int(target.strip())
        except ValueError:
            return "错误：删除 fact 需要提供数字 ID"
        ok = await graph.soft_delete_fact(fact_id)
        if ok:
            return f"已标记事实 #{fact_id} 为作废，24 小时后自动清理，期间可恢复"
        return f"未找到事实 #{fact_id}"

    elif target_type == "fact_by_content":
        # 根据内容关键词软删除事实（SQL LIKE，不再全量拉取）
        facts = await graph.search_facts_by_keyword(target)
        deleted = 0
        for f in facts:
            await graph.soft_delete_fact(f["id"])
            deleted += 1
        if deleted > 0:
            return f"已标记 {deleted} 条匹配的事实为作废，24 小时后自动清理，期间可恢复"
        return "未找到匹配的事实"
    else:
        return f"未知的删除目标类型: {target_type}"


async def list_memory(type: str | None = None) -> str:
    """分层浏览图谱。无参数→类型概览；传 type→该类型下实体+子节点数。"""
    if type:
        return await _list_entities_by_type(type)
    return await _list_types_overview()


async def _list_types_overview() -> str:
    """类型级概览：只显示类型名+实体数量。"""
    types = await graph.list_entity_types_summary()
    if not types:
        return "图谱为空"
    total = sum(t["count"] for t in types)
    lines = [f"图谱概览（{total} 个实体）"]
    for t in types:
        lines.append(f"- {t['type']} ({t['count']} 个)")
    return "\n".join(lines)


async def _list_entities_by_type(entity_type: str) -> str:
    """列出指定类型下的实体+子节点数。"""
    entities = await graph.list_entities_by_type(entity_type)
    if not entities:
        return f"类型 '{entity_type}' 下没有实体"
    lines = [f"{entity_type} ({len(entities)} 个)"]
    for e in entities:
        pinned_mark = " [固定]" if e["pinned"] else ""
        child_info = f"（{e['child_count']}个子节点）" if e["child_count"] > 0 else ""
        lines.append(f"  - {e['name']}{pinned_mark}{child_info}")
    return "\n".join(lines)


async def delete_conversation(conv_id: str):
    await graph.delete_conversation(conv_id)


async def restore(target_type: str, target: str) -> str:
    """恢复已软删除的记忆。target_type: entity / fact"""
    if target_type == "entity":
        ok = await graph.restore_entity(target)
        if ok:
            return f"已恢复实体「{target}」"
        return f"未找到已作废的实体「{target}」"
    elif target_type == "fact":
        try:
            fact_id = int(target.strip())
        except ValueError:
            return "错误：恢复 fact 需要提供数字 ID"
        ok = await graph.restore_fact(fact_id)
        if ok:
            return f"已恢复事实 #{fact_id}"
        return f"未找到已作废的事实 #{fact_id}"
    else:
        return f"未知的恢复目标类型: {target_type}"


async def list_deprecated() -> str:
    """列出所有已软删除待清理的实体、关系索引和事实。"""
    data = await graph.list_deprecated()
    lines = []
    if data["entities"]:
        lines.append(f"## 已作废实体 ({len(data['entities'])} 个)")
        for e in data["entities"]:
            lines.append(f"- [{e['type']}] {e['name']}（{e['deprecated_at']}）")
    if data["relation_index"]:
        lines.append(f"## 已失效关系 ({len(data['relation_index'])} 条)")
        for r in data["relation_index"]:
            lines.append(f"- {r['from']} → {r['to']}（{r['rel_type']}）[{r['deprecated_at']}]")
    if data["facts"]:
        lines.append(f"## 已作废事实 ({len(data['facts'])} 条)")
        for f in data["facts"]:
            lines.append(f"- #{f['id']} {f['content']}（{f['deprecated_at']}）")
    if not lines:
        return "没有已作废的内容"
    return "\n".join(lines)


def _apply_content_replace(current: str, spec) -> str:
    """正文精确子串替换。未命中或命中多处都报错，由调用方把范围缩到唯一命中。"""
    if not isinstance(spec, dict):
        raise ValueError("content_replace 必须是 {old, new} 对象")
    old = spec.get("old")
    new = spec.get("new")
    if not isinstance(old, str) or not old:
        raise ValueError("content_replace.old 必须是非空字符串")
    if not isinstance(new, str):
        raise ValueError("content_replace.new 必须是字符串，要删掉这段就给空串")
    hits = current.count(old)
    if hits == 0:
        raise ValueError("content_replace 未命中：正文里找不到这段文字，正文未改动")
    if hits > 1:
        raise ValueError(
            f"content_replace 命中 {hits} 处，无法确定改哪一处；"
            f"把 old 扩大到唯一命中再重试，正文未改动"
        )
    return current.replace(old, new, 1)


def _rel_target_name(rel: dict, id_to_name: dict | None) -> str:
    """取一条关系的目标名。存的是 id 时现查，查不到退回自带 name。"""
    if id_to_name and rel.get("id"):
        name = id_to_name.get(rel["id"])
        if name:
            return name
    return rel.get("name") or ""


def _add_relations(current: list, adds, id_to_name: dict | None = None) -> list:
    """追加关系。已存在完全相同的 (name, rel) 对则跳过，不动其它条目。"""
    if not isinstance(adds, (list, tuple)):
        raise ValueError("add_relations 必须是数组")
    merged = list(current)
    seen = {
        (_rel_target_name(r, id_to_name), r.get("rel"))
        for r in merged if isinstance(r, dict)
    }
    for item in adds:
        if not isinstance(item, dict):
            raise ValueError("add_relations 的每一项必须是 {name, rel} 对象")
        if not (item.get("name") or "").strip():
            raise ValueError("add_relations 里有一项没有 name")
        key = (item.get("name"), item.get("rel"))
        if key in seen:
            continue
        merged.append(item)
        seen.add(key)
    return merged


def _remove_relations(current: list, targets, id_to_name: dict | None = None) -> tuple[list, list]:
    """按目标实体名删除关系，返回 (剩下, 实际删掉的目标名)。

    同一目标若挂了多种关系类型，按名删会一起删掉，这是「删单条关系」的语义边界：
    relation 的粒度是 (源, 目标, 类型) 三元组，只想删掉其中一种就用 relations 全量替换。
    """
    if isinstance(targets, (str, dict)):
        targets = [targets]
    if not isinstance(targets, (list, tuple)):
        raise ValueError("remove_relations 必须是数组或单个名称")
    wanted = set()
    for item in targets:
        name = item.get("name") if isinstance(item, dict) else item
        name = (name or "").strip()
        if name:
            wanted.add(name)
    if not wanted:
        raise ValueError("remove_relations 里没有有效的目标名")
    kept, removed = [], []
    for rel in current:
        name = _rel_target_name(rel, id_to_name) if isinstance(rel, dict) else None
        if name in wanted:
            removed.append(name)
            continue
        kept.append(rel)
    return kept, removed


async def _update_entity_fields(target: str, updates: dict) -> str:
    """target_type='entity' 的实现：传什么改什么，没传的一律保留。

    properties / relations / content 三处支持部分修改，不必先把全量读出来抄一遍
    （抄漏一个键就静默丢数据）：
    - properties 默认按键合并，要整体覆盖用 replace_properties，删键用 remove_property_keys
    - relations 保持全量替换语义，追加与删除分别走 add_relations / remove_relations
    - content 整体替换，只改其中一段走 content_replace（精确子串，必须唯一命中）
    - match_keywords / scope / project_domain 传什么改什么，不传保留旧值；
      scope=project 必须有受控 project_domain，general/unknown 必须为空
    """
    full_content = updates.get("content")
    content_replace = updates.get("content_replace")
    prop_patch = updates.get("properties")
    replace_props = updates.get("replace_properties")
    prop_drops = updates.get("remove_property_keys")
    full_rels = updates.get("relations")
    add_rels = updates.get("add_relations")
    drop_rels = updates.get("remove_relations")
    match_keywords = _check_match_keywords(updates.get("match_keywords"))
    scope = updates.get("scope")
    project_domain = updates.get("project_domain")

    if content_replace is not None and full_content is not None:
        raise ValueError("content 与 content_replace 不能同时给：前者整体覆盖，后者只改一处")
    if replace_props is not None and (prop_patch is not None or prop_drops is not None):
        raise ValueError(
            "replace_properties 是整体覆盖，不能与 properties / remove_property_keys 同时给"
        )
    if full_rels is not None and (add_rels is not None or drop_rels is not None):
        raise ValueError(
            "relations 是全量替换，不能与 add_relations / remove_relations 同时给"
        )

    needs_current = (
        content_replace is not None
        or add_rels is not None
        or drop_rels is not None
        or prop_patch is not None
        or prop_drops is not None
        or scope is not None
        or project_domain is not None
    )
    current = None
    if needs_current:
        current = await graph.get_entity_detail(target)
        if not current:
            return f"未找到实体「{target}」"

    notes: list[str] = []
    new_content = full_content
    new_props = replace_props
    new_relations = full_rels

    if scope is not None or project_domain is not None:
        scope, project_domain = _resolve_scope_fields(scope, project_domain, current)
        if scope != (current.get("scope") or "unknown"):
            notes.append(f"适用范围→{scope}")
        if project_domain != current.get("project_domain"):
            notes.append(f"项目域→{project_domain or '无'}")
    if match_keywords is not None:
        notes.append(f"匹配关键词 {len(match_keywords)} 个")

    if replace_props is not None:
        if not isinstance(replace_props, dict):
            raise ValueError("replace_properties 必须是对象")
        notes.append("属性整体覆盖")

    if content_replace is not None:
        new_content = _apply_content_replace(current.get("content") or "", content_replace)
        notes.append("正文局部替换")

    if prop_patch is not None or prop_drops is not None:
        base = current.get("properties") or {}
        if not isinstance(base, dict):
            raise ValueError("该实体现有 properties 不是对象，无法按键合并，改用 replace_properties")
        merged = dict(base)
        if prop_patch is not None:
            if not isinstance(prop_patch, dict):
                raise ValueError("properties 必须是对象")
            merged.update(prop_patch)
            notes.append(f"合并属性 {len(prop_patch)} 个键")
        if prop_drops:
            if not isinstance(prop_drops, (list, tuple)):
                raise ValueError(
                    "remove_property_keys 必须是键名数组；传字符串会按字符逐个删"
                )
            gone = [k for k in prop_drops if k in merged]
            for key in gone:
                merged.pop(key)
            notes.append(
                f"删除属性键 {len(gone)} 个" if gone else "要删的属性键都不存在，未改动"
            )
        new_props = merged

    if add_rels is not None or drop_rels is not None:
        base = current.get("relations") or []
        # relations 里存的是 id，增删按名字操作，比对前要把两边统一成名字
        id_to_name = await graph.relation_name_map()
        merged_rels = list(base)
        if add_rels:
            before = len(merged_rels)
            merged_rels = _add_relations(merged_rels, add_rels, id_to_name)
            added = len(merged_rels) - before
            notes.append(f"追加关系 {added} 条" if added else "要追加的关系都已存在")
        if drop_rels:
            merged_rels, removed = _remove_relations(merged_rels, drop_rels, id_to_name)
            notes.append(f"删除关系 {len(removed)} 条" if removed else "要删的关系不存在，未改动")
        new_relations = merged_rels

    keywords = _check_keywords(updates.get("keywords"))
    ok = await graph.update_entity(
        target,
        new_name=updates.get("name"),
        new_type=updates.get("type"),
        new_props=new_props,
        new_content=new_content,
        new_relations=new_relations,
        new_summary=updates.get("summary"),
        new_keywords=keywords,
        new_match_keywords=match_keywords,
        new_scope=scope,
        new_project_domain=project_domain,
    )
    if not ok:
        return f"未找到实体「{target}」"
    display_name = updates.get("name") or target
    if notes:
        return f"已更新实体「{display_name}」：" + "、".join(notes)
    return f"已更新实体「{display_name}」"


async def update(target_type: str, target: str, updates: dict) -> str:
    """更新图谱中的记忆。支持更新事实内容和实体属性。"""
    if target_type == "fact":
        try:
            fact_id = int(target.strip())
        except ValueError:
            return "错误：更新 fact 需要提供数字 ID"
        ok = await graph.update_fact(
            fact_id,
            content=updates.get("content"),
            ftype=updates.get("type"),
            about_entities=updates.get("about_entities"),
        )
        if ok:
            return f"已更新事实 #{fact_id}"
        return f"未找到事实 #{fact_id}"

    elif target_type == "entity":
        try:
            return await _update_entity_fields(target, updates)
        except ValueError as e:
            return f"错误：{e}"

    elif target_type == "entity_importance":
        imp = updates.get("importance")
        if imp is None:
            return "错误：更新 entity_importance 需要提供 importance 字段"
        ok = await graph.update_entity(target, new_type=None, new_props=None)
        if not ok:
            return f"未找到实体「{target}」"
        await graph.set_importance(target, imp)
        return f"已更新实体「{target}」重要度为 {imp}"

    elif target_type == "entity_pinned":
        pinned = updates.get("pinned")
        if pinned is None:
            return "错误：更新 entity_pinned 需要提供 pinned 字段"
        ok = await graph.update_entity(target, new_type=None, new_props=None)
        if not ok:
            return f"未找到实体「{target}」"
        await graph.set_pinned(target, bool(pinned))
        return f"已更新实体「{target}」固定状态为 {bool(pinned)}"

    elif target_type == "entity_root":
        is_root = updates.get("is_root")
        if is_root is None:
            return "错误：更新 entity_root 需要提供 is_root 字段"
        ok = await graph.update_entity(target, new_type=None, new_props=None)
        if not ok:
            return f"未找到实体「{target}」"
        await graph.set_root(target, bool(is_root))
        return f"已更新实体「{target}」根节点状态为 {bool(is_root)}"

    elif target_type == "entity_stale_check":
        stale_check = updates.get("stale_check")
        if stale_check is None:
            return "错误：更新 entity_stale_check 需要提供 stale_check 字段"
        ok = await graph.update_entity(target, new_type=None, new_props=None)
        if not ok:
            return f"未找到实体「{target}」"
        await graph.set_stale_check(target, bool(stale_check))
        return f"已更新实体「{target}」是否参与过时检查为 {bool(stale_check)}"

    else:
        return (
            f"未知的更新目标类型: {target_type}，支持: fact / entity / entity_importance / "
            f"entity_pinned / entity_root / entity_stale_check"
        )


async def merge(source: str, target: str, preview: bool = False) -> str:
    """将源实体合并到目标实体。
    preview=True 时只干跑，返回会迁走哪些关系、哪些事实、属性有无冲突，不落库。
    正式执行时走的也是同一份计划，保证预览与执行一致。
    """
    try:
        if preview:
            plan = await graph.preview_merge(source, target)
            if not plan.get("ok"):
                return plan.get("error", "无法预览合并")
            return _format_merge_preview(plan, await graph.relation_name_map())
        return await graph.merge_entities(source, target)
    except Exception as e:
        return f"(无法合并实体: {e})"


def _format_merge_preview(plan: dict, id_to_name: dict | None = None) -> str:
    """把合并计划排版成可直接阅读的干跑报告。"""
    lines = [
        f"合并干跑：「{plan['source']['name']}」→「{plan['target']['name']}」（未写入任何数据）",
        f"源实体：type={plan['source']['type']}，重要度 {plan['source']['importance']}，"
        f"内容 {plan['source']['content_length']} 字{'（有内容，合并后会随源实体作废）' if plan['source_content_lost'] else '（内容为空）'}",
        f"目标实体：type={plan['target']['type']}，重要度 {plan['target']['importance']}",
    ]
    if plan["type_conflict"]:
        lines.append(
            f"类型冲突：源 {plan['source']['type']} 与目标 {plan['target']['type']} 不同，"
            "合并后源类型丢失，需确认是否本就同类"
        )
    lines.append(
        f"关系：将迁走 {plan['relations_to_move_count']} 条，"
        f"目标已有 {plan['relations_already_present_count']} 条重复（跳过）"
    )
    id_to_name = id_to_name or {}
    for r in plan["relations_to_move"][:20]:
        target = _rel_target_name(r, id_to_name) or r.get("id")
        lines.append(f"  + {plan['source']['name']} → {target}（{r.get('rel', '')}）")
    lines.append(f"入边：{plan['inbound_relations_count']} 条指向源实体的关系将改指目标")
    for r in plan["inbound_relations"][:10]:
        lines.append(f"  ~ {r['from']} → {plan['source']['name']}（{r['rel_type']}）")
    lines.append(f"事实：{plan['facts_to_move_count']} 条将改挂到目标实体")
    for f in plan["facts_to_move"][:10]:
        lines.append(f"  + #{f['id']} {f['content'][:70]}")
    lines.append(f"属性：新增 {plan['properties_to_add_count']} 项")
    for k, v in list(plan["properties_to_add"].items())[:10]:
        lines.append(f"  + {k} = {v}")
    if plan["properties_conflict_count"]:
        lines.append(f"属性冲突 {plan['properties_conflict_count']} 项（保留目标值）：")
        for k, v in list(plan["properties_conflict"].items())[:10]:
            lines.append(f"  ! {k}：源 {v['source']!r} / 目标 {v['target']!r}")
    if plan["importance_after"] != plan["importance_before"]:
        lines.append(f"重要度：{plan['importance_before']} → {plan['importance_after']}（取高值）")
    if plan["pinned_after"] and not plan["target"]["pinned"]:
        lines.append("固定状态：源实体已固定，目标将变为固定")
    lines.append(f"最后一步：软删除源实体「{plan['source']['name']}」")
    return "\n".join(lines)


# ── 实体历史与回滚 ──────────────────────────────────────


async def list_history(name: str, limit: int | None = None) -> str:
    """列出某个实体的历史版本摘要（不含全文）。"""
    versions = await graph.list_entity_history(name, limit=limit)
    if not versions:
        return (f"实体「{name}」没有历史版本。"
                f"新实体要改过一次之后才会有快照（每实体保留最近 "
                f"{graph.history_versions()} 版）。")
    lines = [f"实体「{name}」的历史版本（保留最近 {graph.history_versions()} 版，新→旧）："]
    for v in versions:
        head = v["content_head"] or "（正文为空）"
        lines.append(
            f"- v{v['version']}　{v['changed_at']}　[{v['change_kind']}] {v['change_note']}\n"
            f"    type={v['type']}　正文 {v['content_len']} 字　重要度 {v['importance']}"
            f"{'　固定' if v['pinned'] else ''}{'　根节点' if v['is_root'] else ''}\n"
            f"    {head}"
        )
    lines.append("看全文用 get_entity_history(name, version)；回滚用 rollback_entity(name, version)。")
    return "\n".join(lines)


async def get_history_version(name: str, version: int) -> str:
    """读取某一版历史快照的全文。"""
    snap = await graph.get_entity_history_version(name, version)
    if not snap:
        return (f"实体「{name}」没有第 {version} 版历史（可能已被裁到最近 "
                f"{graph.history_versions()} 版之内）。")
    rels = snap["relations"]
    lines = [
        f"实体「{name}」第 {version} 版（存于 {snap['changed_at']}，"
        f"改动类型 {snap['change_kind']}：{snap['change_note']}）",
        f"type: {snap['type']}",
        f"importance: {snap['importance']}　pinned: {snap['pinned']}　is_root: {snap['is_root']}",
        f"created_at: {snap['created_at']}　updated_at: {snap['updated_at']}",
        f"stale_marked_at: {snap['stale_marked_at']}　verified_until: {snap['verified_until']}",
        f"scope: {snap['scope']}　project_domain: {snap['project_domain']}",
        f"match_keywords: {snap['match_keywords']}",
        f"relations（{len(rels)} 条）:",
    ]
    id_to_name = await graph.relation_name_map()
    for r in rels:
        if isinstance(r, dict):
            target = id_to_name.get(r.get("id")) if r.get("id") else None
            target = target or r.get("name") or r.get("id")
            lines.append(f"  - {target}（{r.get('rel', '')}）")
        else:
            lines.append(f"  - {r}")
    props = snap["properties"]
    if props:
        lines.append(f"properties（{len(props)} 项）:")
        for k, v in props.items():
            lines.append(f"  - {k} = {v}")
    lines.append("content:")
    lines.append(snap["content"] or "（空）")
    return "\n".join(lines)


async def rollback(name: str, version: int, dry_run: bool = True,
                   new_name: str | None = None) -> str:
    """把实体回滚到某一版历史。默认干跑，只出 diff；dry_run=False 才写入。

    回滚前会把当前状态再存一版，因此回滚本身也可回溯。
    """
    result = await graph.rollback_entity(name, version, dry_run=dry_run, new_name=new_name)
    if not result.get("ok"):
        return f"错误：{result.get('error')}"

    head = (f"回滚{'干跑' if dry_run else '执行'}：实体「{name}」→ 第 {version} 版"
            f"（该版存于 {result['snapshot_changed_at']}，"
            f"改动类型 {result['snapshot_kind']}）")
    changes = result["diff"]
    if not changes:
        return head + "\n当前状态与该版完全一致，无需改动。"

    lines = [head, f"会改动 {len(changes)} 个字段："]
    for c in changes:
        field = c["field"]
        if field in ("content", "relations", "properties", "match_keywords"):
            lines.append(
                f"- {field}：{c.get('current_len', 0)} 字 → {c.get('target_len', 0)} 字"
            )
        else:
            lines.append(f"- {field}：{c['current']!r} → {c['target']!r}")
    lines.append(result["note"])
    for w in result.get("warnings") or []:
        lines.append(f"注意：{w}")
    if dry_run:
        lines.append("以上为干跑，未写入。确认后传 dry_run=false 执行。")
    else:
        lines.append("已写入。回滚前的状态已存为新的一版历史，如需撤销可再回滚到该版。")
    return "\n".join(lines)
