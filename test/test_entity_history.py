# 实体历史快照与回滚 —— 规范化测试
#
# 覆盖：版本裁剪、回滚还原、回滚可回溯、改名、撞名、布尔回滚、
#       同值重放不吃额度、边界输入、prune 不误删、仓储安全。
#
# 全部在真库副本上跑（见 conftest.graph 夹具）；夹具收尾会断言真库未被改动。
import json

import pytest

pytestmark = pytest.mark.asyncio


# ══════════════════════════════════════════════════════════
# A 版本裁剪
# ══════════════════════════════════════════════════════════

async def test_A_版本裁剪_只留最新N版(graph):
    from app.core import graph as G
    from app.core.db import history_versions

    n = history_versions()
    assert n == 5, f"默认应为 5，实为 {n}"
    name = graph.unique_name("_t_trim")
    await G.upsert_entity(name, "fact", content="v0")
    assert await G.list_entity_history(name) == [], "创建不是覆盖，不该有历史"

    for i in range(1, n + 3):
        await G.update_entity(name, new_content=f"v{i}")
        hist = await G.list_entity_history(name)
        assert len(hist) <= n, f"第 {i} 次改动后超上限：{len(hist)}"

    hist = await G.list_entity_history(name)
    assert [h["version"] for h in hist] == list(range(n + 2, 2, -1)), \
        f"应留最新 {n} 版，实为 {[h['version'] for h in hist]}"
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (name,)) == f"v{n + 2}"


async def test_A_版本上限可由配置调整(graph, monkeypatch):
    """配置项真的生效，不是摆设。"""
    from app.core import graph as G
    from app.core import db as dbmod

    monkeypatch.setattr(dbmod.settings, "entity_history_versions", 1, raising=False)
    name = graph.unique_name("_t_cfg")
    await G.upsert_entity(name, "fact", content="c0")
    for i in range(1, 4):
        await G.update_entity(name, new_content=f"c{i}")
    assert len(await G.list_entity_history(name)) == 1


# ══════════════════════════════════════════════════════════
# B 回滚还原
# ══════════════════════════════════════════════════════════

async def test_B_回滚逐列还原(graph):
    from app.core import graph as G

    name = graph.unique_name("_t_rb")
    target = await graph.scalar(
        "SELECT name FROM entities WHERE deprecated_at IS NULL LIMIT 1")
    await G.upsert_entity(
        name, "概念", content="B0 原文",
        relations=[{"name": target, "rel": "关联"}], props={"k": "v"},
    )
    await G.set_importance(name, 7)
    await G.set_stale_mark(name, stale_marked_at="2025:01:02:03:04:05",
                           verified_until="2026:12:31:00:00:00")

    # 改动，制造历史 v1
    await G.update_entity(name, new_content="B1 改后", new_type="fact")
    hist = await G.list_entity_history(name)
    snap = await G.get_entity_history_version(name, hist[0]["version"])

    plan = await G.rollback_entity(name, snap["version"], dry_run=True)
    assert plan["ok"] and plan["dry_run"]
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (name,)) == "B1 改后", \
        "干跑不得写库"

    res = await G.rollback_entity(name, snap["version"], dry_run=False)
    assert res["ok"]
    row = await graph.fetchone(
        "SELECT type, content, relations, properties, importance, pinned, is_root, "
        "stale_marked_at, verified_until, created_at FROM entities WHERE name=?", (name,))
    for field in ("type", "content", "importance", "pinned", "is_root",
                  "stale_marked_at", "verified_until", "created_at"):
        assert row[field] == snap[field], f"{field} 未还原：{row[field]!r} != {snap[field]!r}"
    assert json.loads(row["relations"]) == snap["relations"]
    assert json.loads(row["properties"]) == snap["properties"]
    assert row["content"] == "B0 原文"


# ══════════════════════════════════════════════════════════
# C 回滚可回溯
# ══════════════════════════════════════════════════════════

async def test_C_回滚本身可回溯(graph):
    from app.core import graph as G

    name = graph.unique_name("_t_undo")
    await G.upsert_entity(name, "fact", content="C0")
    await G.update_entity(name, new_content="C1")
    first = (await G.list_entity_history(name))[0]

    await G.rollback_entity(name, first["version"], dry_run=False)
    hist = await G.list_entity_history(name)
    kinds = {h["change_kind"] for h in hist}
    assert "rollback" in kinds, "回滚应新存一版"
    rb = [h for h in hist if h["change_kind"] == "rollback"][0]
    assert rb["content_head"] == "C1", f"rollback 版应记回滚前状态，实为 {rb['content_head']!r}"

    await G.rollback_entity(name, rb["version"], dry_run=False)
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (name,)) == "C1", \
        "应能回滚回滚前的状态"


# ══════════════════════════════════════════════════════════
# D/E 改名
# ══════════════════════════════════════════════════════════

async def test_D_改名不丢任何列(graph):
    """改名是 INSERT+DELETE 重建行，历史上漏过列导致 embedding 被静默清空。"""
    from app.core import graph as G

    old = graph.unique_name("_t_rn_old")
    new = graph.unique_name("_t_rn_new")
    await G.upsert_entity(old, "fact", content="D 正文", props={"p": 1})
    await G.set_stale_mark(old, stale_marked_at="2025:05:06:07:08:09",
                           verified_until="2027:01:01:00:00:00")
    fake_vec = json.dumps({"v": [0.1] * 1024, "f": "fp"}, separators=(",", ":"))
    d = await graph.connect()
    await d.execute("UPDATE entities SET embedding=?, importance=6, pinned=1 WHERE name=?",
                    (fake_vec, old))
    await d.commit()

    before = dict(await graph.fetchone(
        "SELECT * FROM entities WHERE name=?", (old,)))
    await G.update_entity(old, new_name=new)
    after = dict(await graph.fetchone("SELECT * FROM entities WHERE name=?", (new,)))

    assert before["embedding"] == after["embedding"], "embedding 被清空了"
    assert after["embedding"] is not None
    assert before["stale_marked_at"] == after["stale_marked_at"]
    assert before["verified_until"] == after["verified_until"]
    for col in ("type", "content", "relations", "properties", "importance",
                "pinned", "is_root", "created_at", "deprecated_at"):
        assert before[col] == after[col], f"改名丢了 {col}"


async def test_E_历史跟随改名且回滚改回原名(graph):
    from app.core import graph as G

    old = graph.unique_name("_t_hr_old")
    new = graph.unique_name("_t_hr_new")
    await G.upsert_entity(old, "fact", content="E0")
    await G.update_entity(old, new_content="E1")
    await G.update_entity(old, new_name=new)

    assert await graph.scalar("SELECT COUNT(*) FROM entities WHERE name=?", (old,)) == 0
    assert await graph.scalar("SELECT COUNT(*) FROM entity_history WHERE name=?", (old,)) == 0, \
        "旧名下不该留孤儿历史"
    hist = await G.list_entity_history(new)
    assert hist, "历史应跟随改名"

    ren = [h for h in hist if h["change_kind"] == "rename"]
    assert ren, "应有一条 rename 快照"
    snap = await G.get_entity_history_version(new, ren[0]["version"])
    assert snap["name_at_snapshot"] == old

    res = await G.rollback_entity(new, ren[0]["version"], dry_run=False)
    assert res["ok"] and res.get("renamed") is True
    assert res["restored_name"] == old
    assert await graph.scalar("SELECT COUNT(*) FROM entities WHERE name=?", (old,)) == 1
    dangling = await graph.scalar(
        "SELECT COUNT(*) FROM relation_index ri WHERE ri.deprecated_at IS NULL "
        "AND ri.entity_name=? AND ri.target_name NOT IN (SELECT name FROM entities)", (old,))
    assert dangling == 0


# ══════════════════════════════════════════════════════════
# F 撞名回滚（含软删除行占位 —— 回归 BUG-1）
# ══════════════════════════════════════════════════════════

async def test_F_撞名回滚不留幽灵快照(graph):
    from app.core import graph as G

    a = graph.unique_name("_t_ca")
    b = graph.unique_name("_t_cb")
    c = graph.unique_name("_t_cc")
    await G.upsert_entity(a, "fact", content="A0")
    await G.update_entity(a, new_content="A1")
    v = (await G.list_entity_history(a))[0]["version"]
    await G.update_entity(a, new_name=b)
    await G.update_entity(b, new_name=c)
    await G.upsert_entity(a, "fact", content="占位者")   # 占用原名

    before = await G.list_entity_history(c)
    res = await G.rollback_entity(c, v, dry_run=False)
    after = await G.list_entity_history(c)
    assert res["ok"] is False, "撞名应失败"
    assert len(before) == len(after), f"失败不得留幽灵快照：{len(before)} -> {len(after)}"
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (c,)) == "A1", \
        "失败不得改正文"
    assert not any(h["change_kind"] == "rollback" for h in after), "不得留 rollback 幽灵版"


async def test_F_改名撞上软删除行应被拦下而非抛异常(graph):
    """回归 BUG-1：name 是主键，软删行也占用它；早先占用检查只看未删除行，
    会撞 UNIQUE 约束抛 IntegrityError，且失败前的快照会变成幽灵版本。"""
    from app.core import graph as G

    a = graph.unique_name("_t_soft_a")
    b = graph.unique_name("_t_soft_b")
    await G.upsert_entity(a, "fact", content="S0")
    await G.update_entity(a, new_content="S1")
    v = (await G.list_entity_history(a))[0]["version"]
    await G.update_entity(a, new_name=b)          # b 的历史里 rename 版记住原名 a

    # 软删除 b 之外的一条同名占位行：直接把 a 这个名字做成软删行
    d = await graph.connect()
    await d.execute(
        "INSERT INTO entities (name, type, content, created_at, updated_at, deprecated_at) "
        "VALUES (?, 'fact', '软删占位', ?, ?, ?)",
        (a, "2026:01:01:00:00:00", "2026:01:01:00:00:00", "2026:01:01:00:00:00"))
    await d.commit()

    ren = [h for h in await G.list_entity_history(b) if h["change_kind"] == "rename"][0]
    before = await G.list_entity_history(b)
    res = await G.rollback_entity(b, ren["version"], dry_run=False)
    after = await G.list_entity_history(b)

    assert res["ok"] is False, "撞上软删同名行应返回失败而不是抛异常"
    assert "软删除" in res["error"] or "占用" in res["error"], res["error"]
    assert len(before) == len(after), f"失败不得留幽灵快照：{len(before)} -> {len(after)}"

    # 关键回归点：失败后再做一次无关写入，幽灵版本不得被顺带提交
    other = graph.unique_name("_t_soft_other")
    await G.upsert_entity(other, "fact", content="无关写入")
    await G.update_entity(other, new_content="无关写入2")
    after2 = await G.list_entity_history(b)
    assert not any(h["change_kind"] == "rollback" for h in after2), \
        f"失败的回滚留下了幽灵版本：{[h['change_kind'] for h in after2]}"


# ══════════════════════════════════════════════════════════
# G 布尔回滚
# ══════════════════════════════════════════════════════════

async def test_G_布尔字段可回滚且不虚报(graph):
    from app.core import graph as G

    name = graph.unique_name("_t_bool")
    await G.upsert_entity(name, "fact", content="G0", is_root=False)
    await G.update_entity(name, new_is_root=True)
    hist = await G.list_entity_history(name)
    v = hist[0]["version"]

    plan = await G.rollback_entity(name, v, dry_run=True)
    fields = [c["field"] for c in plan["diff"]]
    assert "is_root" in fields, f"应报出 is_root 变化：{fields}"
    assert "relations" not in fields and "properties" not in fields, \
        f"JSON 列不得虚报：{fields}"

    await G.rollback_entity(name, v, dry_run=False)
    assert await graph.scalar("SELECT is_root FROM entities WHERE name=?", (name,)) == 0, \
        "False 必须能覆盖 True"


# ══════════════════════════════════════════════════════════
# H 同值重放不吃额度（回归 BUG-3 / BUG-3b）
# ══════════════════════════════════════════════════════════

async def test_H_假调用不新增版本(graph):
    from app.core import graph as G

    name = graph.unique_name("_t_noop")
    await G.upsert_entity(name, "fact", content="H0")
    await G.update_entity(name, new_content="H1")
    n0 = len(await G.list_entity_history(name))

    await G.update_entity(name, new_type=None, new_props=None)
    await G.update_entity(name, new_content=None)
    await G.update_entity(name, new_name=name)
    assert len(await G.list_entity_history(name)) == n0


async def test_H_同值upsert重放不吃额度且变更仍会存快照(graph):
    """回归 BUG-3：同值重放曾把含原始正文的快照挤出窗口，导致再也回不去。"""
    from app.core import graph as G

    name = graph.unique_name("_t_same")
    await G.upsert_entity(name, "fact", content="原始正文")
    await G.update_entity(name, new_content="改后正文")
    hist = await G.list_entity_history(name)
    assert any(h["content_head"] == "原始正文" for h in hist), "改动前应有含原始正文的快照"

    # 同值重放 10 次：不得新增版本，原始正文那版必须还在
    for _ in range(10):
        await G.upsert_entity(name, "fact", content="改后正文")
    hist = await G.list_entity_history(name)
    assert any(h["content_head"] == "原始正文" for h in hist), \
        f"同值重放挤掉了含原始正文的快照：{[(h['version'], h['content_head']) for h in hist]}"

    # 反向保护：真的有变更时必须照常存快照（别把修复做成漏存）
    await G.upsert_entity(name, "fact", content="第三次正文")
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (name,)) == "第三次正文"
    hist2 = await G.list_entity_history(name)
    assert any(h["content_head"] == "改后正文" for h in hist2), \
        "真实变更必须存快照，否则回退点丢失"


async def test_H_同值batch重放不吃额度(graph):
    """回归 BUG-3b。"""
    from app.core import graph as G

    name = graph.unique_name("_t_bsame")
    await G.upsert_entity(name, "fact", content="批原始正文")
    await G.batch_update_entities([name], importance=3)
    hist = await G.list_entity_history(name)
    assert any(h["content_head"] == "批原始正文" for h in hist)

    for _ in range(10):
        out = await G.batch_update_entities([name], importance=3)
        assert out["applied_count"] == 1, "同值调用仍应算成功"
    hist = await G.list_entity_history(name)
    assert any(h["content_head"] == "批原始正文" for h in hist), \
        f"同值批量重放挤掉了原始快照：{[(h['version'], h['content_head']) for h in hist]}"

    # 反向保护：真变更要存快照
    await G.batch_update_entities([name], importance=7)
    assert any(h["content_head"] == "批原始正文" for h in await G.list_entity_history(name))
    assert await graph.scalar("SELECT importance FROM entities WHERE name=?", (name,)) == 7


# ══════════════════════════════════════════════════════════
# I 边界输入
# ══════════════════════════════════════════════════════════

async def test_I_不存在的实体与版本号(graph):
    from app.core import graph as G

    res = await G.rollback_entity("_t_不存在的实体_", 1, dry_run=False)
    assert res["ok"] is False and "没有第 1 版历史" in res["error"]

    name = graph.unique_name("_t_edge")
    await G.upsert_entity(name, "fact", content="I")
    for bad in (0, -1, -999, 999999):
        r = await G.rollback_entity(name, bad, dry_run=False)
        assert r["ok"] is False, f"version={bad} 应被拒绝"
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (name,)) == "I", \
        "被拒绝的回滚不得改数据"


async def test_I_超长与特殊字符逐字节还原(graph):
    from app.core import graph as G

    name = graph.unique_name("_t_long")
    payload = "长" * 100_000 + "\n换行\t制表 \"引号\" '单引' 😀🎉"
    await G.upsert_entity(name, "fact", content="短")
    await G.update_entity(name, new_content=payload)      # 存下「短」那一版
    await G.update_entity(name, new_content="再改一次")     # 存下 payload 那一版
    # 快照存的是「被覆盖掉的那一版」，所以 payload 现在躺在最新的那版里
    v = [h for h in await G.list_entity_history(name)
         if h["content_len"] == len(payload)][0]["version"]

    await G.rollback_entity(name, v, dry_run=False)
    got = await graph.scalar("SELECT content FROM entities WHERE name=?", (name,))
    assert got == payload, f"超长/特殊字符未逐字节还原：len {len(got or '')} != {len(payload)}"
    assert "😀" in got and "\n" in got


async def test_I_名字含通配符不误伤同形实体(graph):
    """实体名含 % 或 _ 时，任何拼 LIKE 的地方都会串味。"""
    from app.core import graph as G

    pct = graph.unique_name("_t_pct") + "%x"
    decoy = pct.replace("%x", "Xx")     # 在 LIKE 下与 pct 同形
    await G.upsert_entity(pct, "fact", content="p0")
    await G.upsert_entity(decoy, "fact", content="d0")
    await G.update_entity(pct, new_content="p1")
    v = (await G.list_entity_history(pct))[0]["version"]

    await G.rollback_entity(pct, v, dry_run=False)
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (pct,)) == "p0"
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (decoy,)) == "d0", \
        "同形实体被误伤"

    # 含 _ 的名字（LIKE 里 _ 匹配任意单字符）：a 与 other 同形
    a = graph.unique_name("_t_u_a")
    other = a.replace("_a", "Xa")
    assert other != a
    await G.upsert_entity(a, "fact", content="a0")
    await G.upsert_entity(other, "fact", content="other0")
    await G.update_entity(a, new_content="u1")
    va = (await G.list_entity_history(a))[0]["version"]

    before = await G.list_entity_history(other)
    await G.rollback_entity(a, va, dry_run=False)
    after = await G.list_entity_history(other)
    assert len(before) == len(after), "含 _ 的名字在回滚时污染了同形实体"
    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (other,)) == "other0"


async def test_I_空relations可回滚且索引被清(graph):
    from app.core import graph as G

    target = await graph.scalar(
        "SELECT name FROM entities WHERE deprecated_at IS NULL LIMIT 1")
    name = graph.unique_name("_t_empty_rel")
    await G.upsert_entity(name, "fact", content="R0", relations=[{"name": target, "rel": "r"}])
    assert await graph.scalar(
        "SELECT COUNT(*) FROM relation_index WHERE entity_name=?", (name,)) == 1

    # 把 relations 清空 → 存下「有 1 条边」的那一版
    await G.update_entity(name, new_relations=[])
    assert await graph.scalar(
        "SELECT COUNT(*) FROM relation_index WHERE entity_name=?", (name,)) == 0
    v = (await G.list_entity_history(name))[0]["version"]

    # 回滚应把那条边写回来
    await G.rollback_entity(name, v, dry_run=False)
    assert json.loads(await graph.scalar(
        "SELECT relations FROM entities WHERE name=?", (name,))) == [{"name": target, "rel": "r"}]
    assert await graph.scalar(
        "SELECT COUNT(*) FROM relation_index WHERE entity_name=?", (name,)) == 1, \
        "回滚 relations 后索引必须重建"

    # 反向：再回滚到「空 relations」那一版，索引应被清空
    await G.update_entity(name, new_relations=[])
    v2 = (await G.list_entity_history(name))[0]["version"]
    await G.rollback_entity(name, v2, dry_run=False)
    assert json.loads(await graph.scalar(
        "SELECT relations FROM entities WHERE name=?", (name,))) == [{"name": target, "rel": "r"}]
    assert await graph.scalar(
        "SELECT COUNT(*) FROM relation_index WHERE entity_name=?", (name,)) == 1


async def test_I_空name的关系跳过并告警但不拦回滚(graph):
    """回归（verifier 发现）：快照里 name 为空的关系会变成指向 '' 的悬空边。

    处理方式是「跳过该条 + 如实告警」，而不是拒绝整个回滚——
    回滚的价值是把正文救回来，不该被一条脏关系拦住。
    """
    from app.core import graph as G

    target = await graph.scalar(
        "SELECT name FROM entities WHERE deprecated_at IS NULL LIMIT 1")
    name = graph.unique_name("_t_empty_name")
    await G.upsert_entity(name, "fact", content="E0",
                          relations=[{"name": target, "rel": "好边"}])
    await G.update_entity(name, new_content="E1")
    v = (await G.list_entity_history(name))[0]["version"]

    # 把快照改成「一条好边 + 一条 name 为空」
    d = await graph.connect()
    await d.execute(
        "UPDATE entity_history SET relations=? WHERE name=? AND version=?",
        (json.dumps([{"name": target, "rel": "好边"}, {"name": "", "rel": "空名"}],
                    ensure_ascii=False), name, v))
    await d.commit()

    res = await G.rollback_entity(name, v, dry_run=False)
    assert res["ok"] is True, f"不该因空名关系拒绝回滚：{res.get('error')}"
    assert res.get("warnings"), "应就有问题的关系给出告警"
    assert any("空" in w for w in res["warnings"]), res["warnings"]

    assert await graph.scalar("SELECT content FROM entities WHERE name=?", (name,)) == "E0"
    empty_edges = await graph.scalar(
        "SELECT COUNT(*) FROM relation_index WHERE entity_name=? AND target_name=''", (name,))
    assert empty_edges == 0, "产生了指向空名字的悬空边"
    good = await graph.scalar(
        "SELECT COUNT(*) FROM relation_index WHERE entity_name=? AND target_name=?", (name, target))
    assert good == 1, "有效的边应保留"


async def test_I_结构损坏的关系快照被拒绝且不留半成品(graph):
    """回归 BUG-2：快照里缺 name 键时，索引重建会抛 KeyError，
    而正文已经写进去了 → 留下「正文已改、索引未重建」的半成品。"""
    from app.core import graph as G

    name = graph.unique_name("_t_bad_rel")
    await G.upsert_entity(name, "fact", content="Y2 正文")
    await G.update_entity(name, new_content="Y2 改后")
    hist = await G.list_entity_history(name)
    v = [h for h in hist if h["change_kind"] == "update"][0]["version"]

    d = await graph.connect()
    await d.execute(
        "UPDATE entity_history SET relations=? WHERE name=? AND version=?",
        (json.dumps([{"rel": "缺name键"}], ensure_ascii=False), name, v))
    await d.commit()

    before = await graph.scalar("SELECT content FROM entities WHERE name=?", (name,))
    res = await G.rollback_entity(name, v, dry_run=False)
    after = await graph.scalar("SELECT content FROM entities WHERE name=?", (name,))

    assert res["ok"] is False, "结构损坏的快照应被拒绝"
    assert "name 键" in res["error"] or "relations" in res["error"], res["error"]
    assert before == after, f"被拒绝的回滚改了正文（半成品）：{before!r} -> {after!r}"
    kinds = [h["change_kind"] for h in await G.list_entity_history(name)]
    assert "rollback" not in kinds, f"失败留下了幽灵快照：{kinds}"


# ══════════════════════════════════════════════════════════
# J prune 不误删
# ══════════════════════════════════════════════════════════

async def test_J_prune不误删含下划线的实体(graph):
    from app.core import graph as G
    from app.core.db import cleanup_expired

    a = "_t_pr_a_1"
    b = "_t_pr_aX1"     # 在 LIKE 下与 a 同形
    d = await graph.connect()
    for name in (a, b):
        await d.execute("DELETE FROM entities WHERE name=?", (name,))
        await d.execute("DELETE FROM entity_history WHERE name=?", (name,))
    await d.commit()

    await G.upsert_entity(a, "fact", content="J-a")
    await G.update_entity(a, new_content="J-a2")
    await G.upsert_entity(b, "fact", content="J-b")
    await G.update_entity(b, new_content="J-b2")
    assert await graph.scalar("SELECT COUNT(*) FROM entity_history WHERE name=?", (b,)) == 1

    # 物理清掉 a（模拟超过保留窗口）
    await d.execute("DELETE FROM entities WHERE name=?", (a,))
    await d.commit()
    await cleanup_expired()

    assert await graph.scalar("SELECT COUNT(*) FROM entity_history WHERE name=?", (a,)) == 0, \
        "孤儿历史应被清掉"
    assert await graph.scalar("SELECT COUNT(*) FROM entity_history WHERE name=?", (b,)) == 1, \
        "同形名的历史被误删（LIKE 通配符污染）"
    assert await graph.scalar("SELECT COUNT(*) FROM entities WHERE name=?", (b,)) == 1


async def test_J_清理不误删真实实体的历史(graph):
    from app.core import graph as G
    from app.core.db import cleanup_expired

    real = await graph.scalar(
        "SELECT name FROM entities WHERE deprecated_at IS NULL ORDER BY name LIMIT 1")
    d = await graph.connect()
    await d.execute(
        "INSERT INTO entity_history (name, version, changed_at, change_kind, content) "
        "VALUES (?, 999, '2026:01:01:00:00:00', 'update', 'seed')", (real,))
    await d.commit()
    await cleanup_expired()
    assert await graph.scalar(
        "SELECT COUNT(*) FROM entity_history WHERE name=? AND version=999", (real,)) == 1


# ══════════════════════════════════════════════════════════
# K 存储代价
# ══════════════════════════════════════════════════════════

async def test_K_历史表不含向量且体积可控(graph):
    from app.core import graph as G

    cols = [r[1] for r in await graph.fetchall("PRAGMA table_info(entity_history)")]
    assert "embedding" not in cols, f"历史表不得存向量：{cols}"

    d = await graph.connect()
    names = [graph.unique_name("_t_cost") for _ in range(20)]
    for n in names:
        await G.upsert_entity(n, "fact", content="成本测试正文" * 20)
        for i in range(7):
            await G.update_entity(n, new_content=f"成本测试正文{i}" * 20)
    rows = await graph.scalar(
        "SELECT COUNT(*) FROM entity_history WHERE name LIKE '_t_cost%'")
    assert rows == 20 * 5, f"20 实体各留 5 版，实为 {rows}"
    max_len = await graph.scalar(
        "SELECT MAX(LENGTH(content)) FROM entity_history WHERE name LIKE '_t_cost%'")
    assert max_len < 10_000, f"历史里出现超大字段（疑似向量）：{max_len}"
    # 每行都远小于一个 1024 维向量的 JSON（约 9-14KB）
    avg = await graph.scalar(
        "SELECT AVG(LENGTH(content)+LENGTH(relations)+LENGTH(properties)) "
        "FROM entity_history WHERE name LIKE '_t_cost%'")
    assert avg < 3000, f"历史行平均过大：{avg}"


# ══════════════════════════════════════════════════════════
# 真实数据规模冒烟
# ══════════════════════════════════════════════════════════

async def test_真实规模批量整理可用(graph):
    """在真库规模（2800+ 实体）的副本上跑一次批量整理，确认不退化。"""
    from app.core import graph as G
    import time

    names = [graph.unique_name("_t_bulk") for _ in range(300)]
    for n in names:
        await G.upsert_entity(n, "fact", content=f"批量 {n}")

    t0 = time.perf_counter()
    out = await G.batch_update_entities(names, importance=3)
    dt = time.perf_counter() - t0
    assert out["applied_count"] == 300 and not out["missing"]
    assert await graph.scalar(
        "SELECT COUNT(*) FROM entities WHERE name LIKE '_t_bulk%' AND importance<>3") == 0
    assert await graph.scalar(
        "SELECT COUNT(*) FROM entities WHERE name LIKE '_t_bulk%' AND name NOT IN "
        "(SELECT name FROM entity_history)") == 0, "每条都应有快照"
    assert dt < 30, f"300 条批量耗时过长：{dt:.1f}s"


async def test_rollback_已软删除实体不复活它(graph):
    """设计边界：历史只覆盖就地修改，不含删除/恢复；回滚不得把软删实体复活。"""
    from app.core import graph as G

    name = graph.unique_name("_t_soft")
    await G.upsert_entity(name, "fact", content="SD0")
    await G.update_entity(name, new_content="SD1")
    v = (await G.list_entity_history(name))[0]["version"]
    await G.soft_delete_entity(name)

    await G.rollback_entity(name, v, dry_run=False)
    dep = await graph.scalar("SELECT deprecated_at FROM entities WHERE name=?", (name,))
    assert dep is not None, "回滚不应复活已软删除的实体"
