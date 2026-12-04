# 测试目录

本目录是项目的规范化测试入口。**测试脚本一律写这里**，不要再散落到
`backend\` 根目录（那里已有一条 hygiene 用例专门盯这件事）。

## 怎么跑

```powershell
# 全量（在仓库根目录执行）
cd G:\games\AIToolkit\backend
.\.venv\Scripts\python.exe -m pytest -c ..\test\pytest.ini

# 只跑某个文件 / 某个用例
.\.venv\Scripts\python.exe -m pytest -c ..\test\pytest.ini ..\test\test_entity_history.py
.\.venv\Scripts\python.exe -m pytest -c ..\test\pytest.ini -k 回滚

# 跳过需要模型/后端的重测试
.\.venv\Scripts\python.exe -m pytest -c ..\test\pytest.ini -m "not slow"
```

或直接用一键脚本（自动处理编码与工作目录）：

```powershell
G:\games\AIToolkit\test\run.ps1
G:\games\AIToolkit\test\run.ps1 -Filter 回滚
```

## 依赖

`pytest` 与 `pytest-asyncio`。已装进 `backend\.venv`；重装环境时补：

```powershell
backend\.venv\Scripts\python.exe -m pip install pytest pytest-asyncio
```

## 铁律：测试只写副本，绝不碰真库

真库是 `backend\data\graph.db`，是全部长期记忆的载体。所有涉及写入的测试
必须通过 `conftest.py` 的 `graph` 夹具拿库——它会给每个用例克隆一份副本，
并把 `core.db.DB_PATH` 重定向过去，用例结束删副本、**并断言真库
`size/mtime/quick_check/行数` 前后完全一致**。

**副本必须走 SQLite backup API（`conftest.clone_db`），禁止 `Copy-Item` / `cp`。**
真库主文件带着未合并的 `-wal`（实测 4.5MB），手工复制会丢掉这部分改动，
得到 `database disk image is malformed` 的坏库。这条坑有专门的用例钉住
（`test_repo_hygiene.py::test_用手工复制会被检出`）。

## 目录内容

```
test/
├── pytest.ini               # pytest 配置（testpaths、asyncio_mode、cache_dir）
├── run.ps1                  # 一键跑测试
├── conftest.py              # 夹具：真库副本、DB 重定向、真库未变断言
├── test_repo_hygiene.py     # 仓储与数据安全（真库健康、克隆正确性、目录规范）
├── test_entity_history.py   # 实体历史快照与回滚
└── README.md                # 本文件
```

## 写新测试的约定

1. 文件名 `test_*.py`，用例名 `test_*`；中文用例名可用，`PYTHONIOENCODING=utf-8` 已在 `run.ps1` 里设好。
2. 要写库的用例：`async def test_x(graph):` —— 用 `graph` 夹具，别自己拼路径。
3. 造数据用 `graph.unique_name("_t_xxx")` 生成前缀名，方便识别与清理；夹具收尾会清理副本，不影响别处。
4. 只读用例可用 `live_db_snapshot` / `db_stats()` 做取证。
5. 断言里写清「为什么」，失败信息要能直接照抄进汇报。
6. 慢测试（要加载嵌入模型、要真实后端）打 `@pytest.mark.slow` 或 `@pytest.mark.needs_server`。

## 已知坑

- **不要**在测试里调用 `recall.refresh_embeddings()` 之类会加载 ONNX 嵌入模型的方法：模型加载在本机会挂住。要造向量数据就直接用 SQL 写 `entities.embedding`（格式 `{"v":[1024 个 float],"f":"指纹"}`）。
- 控制台是 GBK，中文输出会乱码；`run.ps1` 已设 `PYTHONIOENCODING=utf-8`，手工跑请自己设。
- pytest 缓存目录固定在 `.tmp/pytest_cache`，别改回默认（沙箱会拦 `test/` 下建目录）。
