"""存量实体 summary 回填 + 全量向量重算。

分三步，每步独立可查：
  1. 为 summary 为空的活跃实体，取正文首段（剥环境前缀）写入 summary。
  2. 统计回填结果（非空数、长度分布、弱摘要条数）。
  3. 全量重算向量（指纹已含 summary，因此所有实体都会失效一次）。

幂等：只处理 summary 为空的实体，重复跑不会再改已回填的行。
keywords 不动，留空由人工按需补。

用法（workdir=backend）：
    .venv\\Scripts\\python.exe ..\\tools\\backfill_summary.py [--dry-run]
"""
import argparse
import asyncio
import statistics
import sys
from pathlib import Path

# 允许从 backend/ 之外的任意工作目录启动
BACKEND = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from app.core import embedding as emb  # noqa: E402
from app.core.db import _connect, close, init_db  # noqa: E402
from app.core.recall import refresh_embeddings  # noqa: E402


async def backfill_summary(dry_run: bool = False) -> dict:
    db = await _connect()
    cur = await db.execute(
        "SELECT name, content, summary FROM entities "
        "WHERE deprecated_at IS NULL ORDER BY name"
    )
    rows = await cur.fetchall()

    filled = 0
    empty_both = 0
    lengths: list[int] = []
    weak: list[tuple[str, int]] = []
    too_long: list[tuple[str, int]] = []

    for row in rows:
        existing = (row["summary"] or "").strip()
        if existing:
            lengths.append(len(existing))
            continue
        para = emb.first_paragraph(row["content"] or "")
        if not para:
            empty_both += 1
            continue
        lengths.append(len(para))
        if len(para) < 80:
            weak.append((row["name"], len(para)))
        if len(para) > emb.SUMMARY_MAX_CHARS:
            too_long.append((row["name"], len(para)))
        if not dry_run:
            # 只写 summary，不碰 updated_at。摘要回填不是「内容更新」，
            # 刷 updated_at 会让 graph_health 的过时判定整体归零
            # （find_stale_entries 在无 verified_until 时用它兜底判新旧），
            # 「哪些记忆该复查」从此变成一张全空的表。
            await db.execute(
                "UPDATE entities SET summary=? WHERE name=?",
                (para, row["name"]),
            )
        filled += 1

    if not dry_run:
        await db.commit()

    lengths.sort()
    return {
        "total_active": len(rows),
        "already_had_summary": len(rows) - filled - empty_both,
        "filled_now": filled,
        "no_content_at_all": empty_both,
        "dry_run": dry_run,
        "summary_len": {
            "mean": round(statistics.mean(lengths), 1) if lengths else 0,
            "median": lengths[len(lengths) // 2] if lengths else 0,
            "p90": lengths[int(len(lengths) * 0.9)] if lengths else 0,
            "max": lengths[-1] if lengths else 0,
        },
        "weak_summary_lt80": len(weak),
        "weak_samples": weak[:8],
        "over_cap_count": len(too_long),
        "over_cap_samples": too_long[:8],
    }


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="只统计不写库")
    ap.add_argument("--skip-embed", action="store_true", help="跳过向量重算")
    args = ap.parse_args()

    await init_db()
    try:
        stats = await backfill_summary(dry_run=args.dry_run)
        print("=== summary 回填 ===")
        for k, v in stats.items():
            print(f"  {k}: {v}")

        if args.dry_run or args.skip_embed:
            print("跳过向量重算")
            return

        print("=== 向量重算（全量，预计十余分钟）===")
        result = await refresh_embeddings(None)
        print(result)

        # 重算后再确认一次覆盖率，避免「报了 updated=N 但库里仍有 stale」
        cur = await (await _connect()).execute(
            "SELECT COUNT(*) FROM entities WHERE deprecated_at IS NULL AND embedding IS NULL"
        )
        print("缺向量实体:", (await cur.fetchone())[0])
    finally:
        await close()


if __name__ == "__main__":
    asyncio.run(main())
