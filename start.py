import subprocess
import sys
import os
import signal
import time
import re
import socket
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "web" / "aitoolkit"
LOG_DIR = ROOT / "logs"

BACKEND_PORT = 18000
FRONTEND_PORT = 15173

BACKEND_START_TIMEOUT = 10
FRONTEND_START_TIMEOUT = 15

# 看门狗参数。后端卡死的形态是进程还在、端口还在 LISTENING，但 /api/health
# 不响应：向量编码（core/recall.py 的 emb.encode_texts）是同步 CPU 推理，
# 跑在 uvicorn 的事件循环线程上，循环被占死后连健康检查都排不上队，进程内
# 的重启接口同样无效。所以探活与强杀必须由后端进程之外的地方做，这里用
# start.py 自己的守护线程，它随 start 一起起来、也随 start 一起退出。
WATCHDOG_INTERVAL_SECONDS = 30
WATCHDOG_TIMEOUT_SECONDS = 8
WATCHDOG_FAIL_THRESHOLD = 3

# 「忙 vs 死」判据：探活失败后采样一段时间的 CPU 增量，超过阈值即认定在干活。
# sample 取 3 秒、门槛 0.6s（约合单核 20%），远比编码期的实际占用（约 100%）宽松，
# 目的是只放过明显在烧 CPU 的进程，不误放真正挂起（CPU 不增长）的进程。
WATCHDOG_BUSY_SAMPLE_SECONDS = 3
WATCHDOG_BUSY_CPU_SECONDS = 0.6

# 进程表与状态机，形态对齐 dsh 的 start-web.py：monitor 只在 mode 为 running
# 时自动拉起退出的子进程，restart/stop 期间把 mode 挪开以免自己杀自己又拉起。
LOCK = threading.Lock()
CHILDREN = {}
STATE = {"mode": "starting", "stopping": False}

# 看门狗与 monitor 共用后端句柄槽位，任一侧重启都要同步，否则看门狗会去探
# 一个已经死掉的旧 pid。
BACKEND_HOLDER = {"proc": None}

FRONTEND_LOG = None
BACKEND_LOG = None


def _log(msg):
    print(msg, flush=True)


def _current(role):
    with LOCK:
        return CHILDREN.get(role)


def _probe_backend(timeout):
    """探活后端 /api/health，返回 (是否健康, 失败原因)。

    用裸 socket 收发 HTTP，不经 urllib：urllib 的代理判定、DNS 解析与全局
    opener 缓存都会让失败收敛成同一个布尔值，无法区分病因。
    """
    try:
        with socket.create_connection(("127.0.0.1", BACKEND_PORT), timeout=timeout) as sock:
            sock.settimeout(timeout)
            sock.sendall((
                f"GET /api/health HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{BACKEND_PORT}\r\n"
                f"Connection: close\r\n\r\n"
            ).encode("ascii"))
            status_line = sock.recv(128).split(b"\r\n", 1)[0]
    except OSError as exc:
        return False, f"{type(exc).__name__}: {exc}"
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"

    if b" 200" not in status_line:
        return False, f"unexpected status line: {status_line[:60]!r}"
    return True, ""


def _backend_healthy(timeout, reason_out=None):
    """探活后端，健康返回 True；传入 reason_out 时把失败原因追加进去。"""
    ok, reason = _probe_backend(timeout)
    if not ok and reason_out is not None:
        reason_out.append(reason)
    return ok


def _spawn_backend(uvicorn):
    # 后端 stdout/stderr 落 logs/backend.log，终端只留启动摘要。落文件后 Python
    # 默认块缓冲，日志会攒到 8KB 才出现，所以强制 PYTHONUNBUFFERED 保住实时性。
    env = dict(os.environ, PYTHONUNBUFFERED="1")
    return subprocess.Popen(
        [str(uvicorn), "app.main:app", "--host", "0.0.0.0", "--port", str(BACKEND_PORT)],
        cwd=BACKEND,
        stdout=BACKEND_LOG if BACKEND_LOG is not None else None,
        stderr=subprocess.STDOUT if BACKEND_LOG is not None else None,
        env=env,
    )


def _spawn_frontend():
    # 断开 stdin，否则 vite 会绑定 r/u/o 单键快捷键，把 aitoolkit> 的输入抢走。
    return subprocess.Popen(
        ["cmd", "/c", "npx vite --host 0.0.0.0 --port %d" % FRONTEND_PORT],
        cwd=FRONTEND,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )


def _pipe_frontend_log(proc):
    """把前端输出剥掉 ANSI 转义后写日志，终端本身不再显示 vite 的刷屏。"""
    global FRONTEND_LOG
    if FRONTEND_LOG is None:
        return
    pipe = proc.stdout
    if pipe is None:
        return
    ansi_re = re.compile(rb"\x1b\[[0-9;]*[a-zA-Z]")
    for line in pipe:
        FRONTEND_LOG.write(ansi_re.sub(b"", line).decode("utf-8", errors="replace"))
        FRONTEND_LOG.flush()


def _listening(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _wait_port(port, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if _listening(port):
            return True
        time.sleep(0.5)
    return False


def _pids_listening_on_frontend_port():
    """占用 FRONTEND_PORT 的监听进程号，用于前端崩溃后清理残留 node 进程。"""
    try:
        out = subprocess.run(
            ["netstat", "-ano", "-p", "TCP"],
            capture_output=True, text=True, timeout=15,
        ).stdout
    except Exception:
        return []
    pids = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[3] == "LISTENING" and parts[1].endswith(f":{FRONTEND_PORT}"):
            try:
                pids.add(int(parts[4]))
            except ValueError:
                pass
    return sorted(pids)


def _kill_frontend_tree(proc):
    """杀前端。npx 会再拉一层 vite 子进程，只 terminate 句柄会留下占端口的孤儿。"""
    for pid in _pids_listening_on_frontend_port():
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                           capture_output=True, timeout=15)
        except Exception as exc:
            _log(f"  Console  : taskkill {pid} failed: {exc}")
    if proc is not None and proc.poll() is None:
        try:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, timeout=15)
        except Exception:
            pass
        try:
            proc.wait(timeout=10)
        except Exception:
            pass


def _pids_listening_on_port():
    """占用 BACKEND_PORT 的监听进程号。

    Windows 上 uvicorn.exe 是 distlib 启动器，真正监听端口的是它拉起的
    python 子进程；只杀启动器会留下一个仍占着端口的孤儿后端，所以按端口
    反查 PID，而不是只认 Popen 返回的那个 pid。
    """
    try:
        out = subprocess.run(
            ["netstat", "-ano", "-p", "TCP"],
            capture_output=True, text=True, timeout=15,
        ).stdout
    except Exception:
        return []
    pids = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[3] == "LISTENING" and parts[1].endswith(f":{BACKEND_PORT}"):
            try:
                pids.add(int(parts[4]))
            except ValueError:
                pass
    return sorted(pids)


def _kill_backend_tree(proc):
    """杀掉后端：先按端口找真正监听的进程，再兜底杀 Popen 句柄与子树。"""
    killed = []
    for pid in _pids_listening_on_port():
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                           capture_output=True, timeout=15)
            killed.append(pid)
        except Exception as exc:
            print(f"  Watchdog : taskkill {pid} failed: {exc}")
    if proc is not None and proc.poll() is None:
        try:
            proc.kill()
        except Exception:
            pass
    if proc is not None:
        try:
            proc.wait(timeout=10)
        except Exception:
            pass
    return killed


def _cpu_seconds(pid):
    """进程累计 CPU 秒数（kernel + user）。取不到返回 None。

    Windows 没有 psutil 时只能走 ctypes。注意 GetProcessTimes 的四个时间
    参数都必须传有效指针，传 None 会直接访问违例崩掉整个 start.py。
    """
    if os.name != "nt":
        return None
    import ctypes
    import ctypes.wintypes as wintypes

    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    k32 = ctypes.windll.kernel32
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.GetProcessTimes.argtypes = [
        wintypes.HANDLE,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ]

    class _FileTime(ctypes.Structure):
        _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]

    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return None
    try:
        created, exited, kernel, user = _FileTime(), _FileTime(), _FileTime(), _FileTime()
        ok = k32.GetProcessTimes(
            handle, ctypes.byref(created), ctypes.byref(exited),
            ctypes.byref(kernel), ctypes.byref(user),
        )
        if not ok:
            return None
        return (
            ((kernel.hi << 32) | kernel.lo) / 1e7
            + ((user.hi << 32) | user.lo) / 1e7
        )
    finally:
        k32.CloseHandle(handle)


def _backend_busy(proc):
    """后端是否在持续烧 CPU（=正在干活，只是事件循环被同步推理占满）。

    采样窗口内 CPU 时间明显增长即判定为忙。判据用「增长」而非绝对占用率：
    进程刚重启时累计值很低，只看绝对值会把刚开始回填的进程误判为空闲。
    """
    pids = _pids_listening_on_port()
    if not pids and proc is not None and proc.poll() is None:
        pids = [proc.pid]
    if not pids:
        return False

    def total():
        vals = [_cpu_seconds(p) for p in pids]
        vals = [v for v in vals if v is not None]
        return sum(vals) if vals else None

    before = total()
    if before is None:
        return False
    time.sleep(WATCHDOG_BUSY_SAMPLE_SECONDS)
    after = total()
    if after is None:
        return False
    return (after - before) >= WATCHDOG_BUSY_CPU_SECONDS


def _watchdog_loop(holder, stop_event, uvicorn):
    """连续探活失败就强杀后端并拉起，修的是事件循环被占死那种卡顿。"""
    fails = 0
    while not stop_event.wait(WATCHDOG_INTERVAL_SECONDS):
        # restart/stop 期间后端正被别人有意杀掉重启，此时探活必然失败，看门狗
        # 不能再插一手拉起，否则会和 do_restart 抢同一个端口。
        if STATE["mode"] != "running":
            fails = 0
            continue
        # 失败原因必须留住：探活失败有连接被拒、超时、响应异常等多种可能，
        # 只打印失败次数会让「后端真死了」和「探活自己坏了」看起来一模一样。
        reasons = []
        if _backend_healthy(WATCHDOG_TIMEOUT_SECONDS, reasons):
            if fails:
                print("  Watchdog : backend recovered, counter reset")
            fails = 0
            continue

        fails += 1
        print(f"  Watchdog : health check failed ({fails}/{WATCHDOG_FAIL_THRESHOLD})"
              f" - {reasons[0] if reasons else 'unknown'}")
        if fails < WATCHDOG_FAIL_THRESHOLD:
            continue

        # 关键判据：探活失败不等于卡死。向量回填是分钟级同步 CPU 推理，期间
        # 事件循环排不上健康检查，但进程完全健康；此时强杀会丢掉它算到一半的
        # 工作，重启后待算量分毫未减，于是「杀→重启→再回填→再被杀」无限循环。
        # 进程在持续烧 CPU 就说明它在干活，只警告、不杀。
        busy = _backend_busy(holder.get("proc"))
        if busy:
            print("  Watchdog : backend unresponsive but burning CPU (working), not killing")
            fails = 0
            continue

        print("  Watchdog : killing unresponsive backend")
        killed = _kill_backend_tree(holder.get("proc"))
        if killed:
            print(f"  Watchdog : killed pid(s) {', '.join(str(p) for p in killed)}")

        proc = _start_backend(uvicorn)
        print(f"  Watchdog : backend restarted (pid={proc.pid})")
        fails = 0


def _start_backend(uvicorn):
    proc = _spawn_backend(uvicorn)
    with LOCK:
        CHILDREN["backend"] = proc
    BACKEND_HOLDER["proc"] = proc
    return proc


def _start_frontend():
    proc = _spawn_frontend()
    with LOCK:
        CHILDREN["frontend"] = proc
    threading.Thread(target=_pipe_frontend_log, args=(proc,), daemon=True).start()
    return proc


def _stop_processes():
    _kill_frontend_tree(_current("frontend"))
    _kill_backend_tree(_current("backend"))
    with LOCK:
        CHILDREN.clear()


def monitor_loop(uvicorn):
    """子进程退出且在 running 态时自动拉起，对齐 dsh 的 monitor_loop。"""
    while not STATE["stopping"]:
        time.sleep(2)
        if STATE["mode"] != "running":
            continue
        with LOCK:
            snapshot = dict(CHILDREN)
        for role, child in snapshot.items():
            if child.poll() is None:
                continue
            # 只删自己快照里的那个句柄：restart 期间 CHILDREN 已换成新进程，
            # 无条件 pop 会把刚拉起的后端从表里抹掉，之后 stop 就杀不掉它。
            with LOCK:
                if CHILDREN.get(role) is child:
                    CHILDREN.pop(role, None)
            if STATE["mode"] != "running":
                continue
            _log(f"[AUTO] {role} stopped unexpectedly - restarting it ...")
            if role == "backend":
                _start_backend(uvicorn)
                _wait_port(BACKEND_PORT, BACKEND_START_TIMEOUT)
            else:
                _start_frontend()
                _wait_port(FRONTEND_PORT, FRONTEND_START_TIMEOUT)
            _log(f"[AUTO] {role} is back up")


def do_restart(uvicorn):
    if STATE["mode"] != "running":
        return
    STATE["mode"] = "restarting"
    _log("[RESTART] stopping backend + frontend ...")
    _stop_processes()
    _log("[RESTART] starting backend + frontend ...")
    _start_backend(uvicorn)
    if not _wait_port(BACKEND_PORT, BACKEND_START_TIMEOUT):
        _log(f"[RESTART] WARN: backend is not listening on {BACKEND_PORT} yet")
    _start_frontend()
    if not _wait_port(FRONTEND_PORT, FRONTEND_START_TIMEOUT):
        _log(f"[RESTART] WARN: frontend is not listening on {FRONTEND_PORT} yet")
    _log("[RESTART] OK - backend and frontend are back up")
    STATE["mode"] = "running"


def do_stop(uvicorn):
    if STATE["mode"] in ("stopping",):
        return
    STATE["mode"] = "stopping"
    STATE["stopping"] = True
    _log("[STOP] stopping backend + frontend ...")
    _stop_processes()
    _log("[OK] stopped")
    sys.exit(0)


def show_status():
    _log(f"[STATUS] backend  127.0.0.1:{BACKEND_PORT}="
         f"{'LISTENING' if _listening(BACKEND_PORT) else 'down'} | "
         f"frontend 127.0.0.1:{FRONTEND_PORT}="
         f"{'LISTENING' if _listening(FRONTEND_PORT) else 'down'}")


def show_help():
    _log("commands:")
    _log("  restart  restart backend + frontend (alias: r)")
    _log("  stop     stop backend + frontend and exit (alias: q / quit / exit)")
    _log("  status   show listening status of backend / frontend")
    _log("  help     show this help (alias: ?)")


def check(cmd, name):
    try:
        subprocess.run(["cmd", "/c", f"{cmd} --version"], capture_output=True, check=True)
    except Exception:
        print(f"[ERROR] {name} not found. Install it first.")
        input()
        sys.exit(1)


def _deps_ready_backend(pip):
    """离线探测后端依赖是否齐全，齐全就完全不碰网络。

    用 --no-index 禁止访问网络 + --dry-run 不写盘，只让 pip 比对已装版本。
    这两个参数缺一不可：不撒 --no-index 的话探测自己就会去连 PyPI，
    网络不通时卡住的就是这一步而不是安装步骤，等于没修。

    实测依赖齐全时约 11 秒返回 0。返回 False 只代表「需要联网装」，
    不代表依赖一定有问题——探测超时、pip 自身异常都归到 False 走安装分支。
    """
    try:
        done = subprocess.run(
            [str(pip), "install", "-r", "requirements.txt",
             "--no-index", "--dry-run", "--disable-pip-version-check"],
            cwd=BACKEND, capture_output=True, timeout=120,
        )
        return done.returncode == 0
    except Exception:
        return False


def _deps_ready_frontend():
    """前端只校验构建器是否存在，不逐个核对包。

    逐个校验 160 个包的成本不值得：缺包会在 vite 启动或构建时抛出明确的
    模块缺失错误，那时是有信息的失败，不是无声卡死。这里要防的只是
    「node_modules 根本不存在」这种需要联网安装的情况。
    """
    return (FRONTEND / "node_modules" / ".bin" / "vite.cmd").exists()


def _install_backend(pip):
    """安装后端依赖。带超时与重试上限，网络不通时快速失败而不是无限卡住。

    失败不中断启动：依赖缺失的后果各不相同——fastembed 缺失只让语义检索
    降级（core/embedding.py 懒加载失败后如实上报 model_available=false），
    后端仍能起来。硬性 sys.exit 会把「能跑」变成「跑不了」，比现在更糟。
    """
    try:
        done = subprocess.run(
            [str(pip), "install", "-r", "requirements.txt",
             "--disable-pip-version-check", "--timeout", "15", "--retries", "1"],
            cwd=BACKEND,
        )
        if done.returncode != 0:
            print(f"[WARN] backend deps install exited {done.returncode}; "
                  f"continuing, some features may be unavailable")
    except Exception as exc:
        print(f"[WARN] backend deps install failed: {exc}; continuing")


def _install_frontend():
    """安装前端依赖，失败同样不中断启动。"""
    try:
        done = subprocess.run(
            ["cmd", "/c", "npm install --no-audit --no-fund"],
            cwd=FRONTEND,
        )
        if done.returncode != 0:
            print(f"[WARN] frontend deps install exited {done.returncode}; continuing")
    except Exception as exc:
        print(f"[WARN] frontend deps install failed: {exc}; continuing")


def main():
    print("=" * 50)
    print("  AI Knowledge Graph Memory System")
    print("=" * 50)
    print()

    check("python", "Python")
    check("node", "Node.js")

    # .env
    env_file = BACKEND / ".env"
    if not env_file.exists():
        import shutil
        shutil.copy(BACKEND / ".env.example", env_file)
        print("[INFO] Created backend/.env - edit it first")
        print()

    # Backend deps
    venv = BACKEND / ".venv"
    if not venv.exists():
        print("Installing backend dependencies...")
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
    pip = venv / "Scripts" / "pip.exe"
    if _deps_ready_backend(pip):
        print("[SKIP] backend dependencies already satisfied")
    else:
        print("[WAIT] installing backend dependencies (needs network)...")
        _install_backend(pip)

    # Frontend deps
    if _deps_ready_frontend():
        print("[SKIP] frontend dependencies already satisfied")
    else:
        print("[WAIT] installing frontend dependencies (needs network)...")
        _install_frontend()

    # Log dir
    LOG_DIR.mkdir(exist_ok=True)
    global FRONTEND_LOG, BACKEND_LOG
    FRONTEND_LOG = open(LOG_DIR / "frontend.log", "w", encoding="utf-8")
    BACKEND_LOG = open(LOG_DIR / "backend.log", "w", encoding="utf-8")

    # Start backend (stdout/stderr → logs/backend.log)
    uvicorn = venv / "Scripts" / "uvicorn.exe"
    backend_proc = _start_backend(uvicorn)
    print(f"  Backend  : starting (pid={backend_proc.pid})")

    # Wait and verify backend
    for i in range(20):
        time.sleep(0.5)
        if backend_proc.poll() is not None:
            print(f"  Backend  : CRASHED (exit={backend_proc.poll()})")
            # 输出已经写进 logs/backend.log，崩溃现场只能从这里取
            log_path = LOG_DIR / "backend.log"
            if log_path.exists():
                tail = log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-15:]
                print("  Log tail :\n" + "\n".join(tail))
            input("Press Enter to exit...")
            sys.exit(1)
        if _backend_healthy(2):
            print(f"  Backend  : ready (http://127.0.0.1:{BACKEND_PORT})")
            break
    else:
        print("  Backend  : WARNING - health check timed out")

    # 看门狗随 start 一起跑：它和后端同在一个提权进程里，杀得动管理员后端；
    # stop_event 让退出时它一并停下，不留在后台反复拉起已经不该跑的后端。
    watchdog_stop = threading.Event()
    threading.Thread(
        target=_watchdog_loop,
        args=(BACKEND_HOLDER, watchdog_stop, uvicorn),
        daemon=True,
    ).start()
    print("  Watchdog : on (probes every %ds)" % WATCHDOG_INTERVAL_SECONDS)

    # Start frontend
    frontend_proc = _start_frontend()
    print(f"  Frontend : starting (pid={frontend_proc.pid})")
    _wait_port(FRONTEND_PORT, FRONTEND_START_TIMEOUT)
    print(f"  Frontend : http://127.0.0.1:{FRONTEND_PORT}")

    threading.Thread(target=monitor_loop, args=(uvicorn,), daemon=True).start()
    STATE["mode"] = "running"

    print()
    print("=" * 50)
    print(f"  API Docs : http://127.0.0.1:{BACKEND_PORT}/docs")
    print("  Logs     : logs/backend.log, logs/frontend.log, data/chat.log")
    print("=" * 50)
    print("aitoolkit console - commands: help | status | restart(r) | stop(q)")
    print("Ctrl+C or type 'stop' to stop.")
    print()

    commands = {
        "restart": lambda: do_restart(uvicorn), "r": lambda: do_restart(uvicorn),
        "stop": lambda: do_stop(uvicorn), "q": lambda: do_stop(uvicorn),
        "quit": lambda: do_stop(uvicorn), "exit": lambda: do_stop(uvicorn),
        "status": show_status,
        "help": show_help, "?": show_help,
    }

    try:
        while True:
            try:
                line = input("aitoolkit> ").strip().lower()
            except EOFError:
                print()
                break
            if not line:
                continue
            fn = commands.get(line)
            if fn:
                fn()
            else:
                _log(f'[?] unknown command "{line}" - try "help"')
    except KeyboardInterrupt:
        pass
    finally:
        STATE["stopping"] = True
        STATE["mode"] = "stopping"
        watchdog_stop.set()
        _stop_processes()
        for handle in (FRONTEND_LOG, BACKEND_LOG):
            if handle is not None:
                handle.close()


if __name__ == "__main__":
    main()
