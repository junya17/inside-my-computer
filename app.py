import os
import time
import json
import logging
import math
import sys
from contextlib import asynccontextmanager
import subprocess
from pathlib import Path
from threading import BoundedSemaphore
import psutil
from fastapi import FastAPI, Query, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware
from sampler import Sampler, SnapshotUnavailable
from history import HistoryConfig, HistoryRecorder, HistoryUnavailable, MAX_RANGE_SECONDS, MAX_POINTS
from analysis_api import router as analysis_router
from ai_analyzer import router as ai_router
from process_tree import ProcessTracker, TREE_INTERVAL


# ========================================
# 1. 基本設定
# ========================================

logger = logging.getLogger(__name__)
SYSTEM_INTERVAL = 1.0
PROCESS_INTERVAL = 2.0
SNAPSHOT_MAX_AGE = 10.0
NATIVE_HELPER_SLOTS = BoundedSemaphore(2)

@asynccontextmanager
async def lifespan(app):
    reset_counters()
    try:
        history = HistoryRecorder(HistoryConfig.from_env())
    except (ValueError, OSError):
        logger.exception("Invalid history configuration; live monitoring continues")
        history = HistoryRecorder(HistoryConfig(enabled=False),
                                  configuration_error="Invalid history configuration")
    app.state.history = history
    history.start()
    process_tracker = ProcessTracker()
    sampler = Sampler({
        "system": (SYSTEM_INTERVAL, collect_system_info),
        "processes": (PROCESS_INTERVAL, collect_processes),
        "process_tree": (TREE_INTERVAL, process_tracker.collect),
    }, on_snapshot=history.submit)
    app.state.sampler = sampler
    try:
        sampler.start()
        yield
    finally:
        try:
            sampler.stop()
        finally:
            history.stop()

app = FastAPI(title="Inside My Computer", version="1.0.0rc1", lifespan=lifespan,
              docs_url=None, redoc_url=None)
# Restrict the Host header to prevent DNS-rebinding access to local telemetry.
# The default launcher also binds strictly to IPv4 loopback.
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
app.include_router(analysis_router)
app.include_router(ai_router)

# Scripts and styles are shipped locally. Existing charts use inline styles;
# no inline scripts, eval, remote asset hosts or frames are permitted.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
       "base-uri 'none'; frame-ancestors 'none'; form-action 'none'")


@app.middleware("http")
async def private_api(request, call_next):
    is_api = request.url.path.startswith("/api/")
    # Defense in depth; local processes can still call the local API.
    if request.client is None or request.client.host not in {"127.0.0.1", "::1"}:
        response = JSONResponse({"detail": "Loopback access only"}, status_code=403)
    elif is_api and (request.headers.get("sec-fetch-site") in {"cross-site", "same-site"} or
            ("origin" in request.headers and
             request.headers["origin"] != "http://" + request.headers.get("host", ""))):
        response = JSONResponse({"detail": "Same-origin API only"}, status_code=403)
    else:
        response = await call_next(request)
    # Also cover rejected API requests. Do not opt in to CORS.
    # This local dashboard is updated in place; never reuse stale JS/CSS or telemetry.
    response.headers["Cache-Control"] = "no-store"
    response.headers["Content-Security-Policy"] = CSP
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    return response

# app.py が存在するディレクトリ
BASE_DIR = Path(__file__).resolve().parent
# macOSのスレッド情報を取得するC言語の実行ファイル
LIBPROC_HELPER = BASE_DIR / "native" / "libproc_threads_json"

# 単位変換
MIB = 1024**2
GIB = 1024**3

# 前回の測定結果を保存
previous_disk = None
previous_disk_time = None

previous_network = None
previous_network_time = None

previous_swap = None
previous_swap_time = None

# プロセスのCPU時間を保存
# キー: (PID, 作成時刻)
# 値: (CPU累積時間, 測定時刻)
previous_cpu_times = {}
system_cpu_ready = False


def reset_counters():
    global previous_disk, previous_disk_time, previous_network, previous_network_time
    global previous_swap, previous_swap_time, previous_cpu_times, system_cpu_ready
    previous_disk = previous_disk_time = None
    previous_network = previous_network_time = None
    previous_swap = previous_swap_time = None
    previous_cpu_times = {}
    system_cpu_ready = False


def latest_sample(name):
    try:
        return app.state.sampler.latest(name, max_age=SNAPSHOT_MAX_AGE)
    except SnapshotUnavailable:
        raise HTTPException(status_code=503, detail=f"{name} sample unavailable")


# ========================================
# 2. 共通関数
# ========================================


def bytes_to_mib(value):
    """バイトをMiBに変換する"""
    return round(value / MIB, 2)


def bytes_to_gib(value):
    """バイトをGiBに変換する"""
    return round(value / GIB, 2)


def calculate_speed(current, previous, elapsed):
    """
    累積カウンターの差分からMiB/秒を計算する。

    current : 今回の累積バイト数
    previous: 前回の累積バイト数
    elapsed : 経過秒数
    """
    if elapsed <= 0 or current < previous:
        return None

    difference = current - previous
    return round(difference / elapsed / MIB, 2)


# ========================================
# 3. Disk I/O
# ========================================


def get_disk_speed():
    global previous_disk, previous_disk_time

    current = psutil.disk_io_counters()
    now = time.monotonic()

    # ディスク情報が取得できない場合
    if current is None:
        previous_disk = previous_disk_time = None
        return {
            "read_speed": None,
            "write_speed": None,
        }

    # 初回は比較対象がないためNoneを返す
    if previous_disk is None:
        previous_disk = current
        previous_disk_time = now

        return {
            "read_speed": None,
            "write_speed": None,
        }

    elapsed = now - previous_disk_time

    # 累積バイト数の差分から速度を計算
    read_speed = calculate_speed(
        current.read_bytes,
        previous_disk.read_bytes,
        elapsed,
    )

    write_speed = calculate_speed(
        current.write_bytes,
        previous_disk.write_bytes,
        elapsed,
    )

    # 次回のために測定値を更新
    previous_disk = current
    previous_disk_time = now

    return {
        "read_speed": read_speed,
        "write_speed": write_speed,
    }


# ========================================
# 4. Network I/O
# ========================================


def get_network_speed():
    global previous_network, previous_network_time

    current = psutil.net_io_counters()
    now = time.monotonic()

    # ネットワーク情報が取得できない場合
    if current is None:
        previous_network = previous_network_time = None
        return {
            "download": None,
            "upload": None,
        }

    if previous_network is None:
        previous_network = current
        previous_network_time = now

        return {
            "download": None,
            "upload": None,
        }

    elapsed = now - previous_network_time

    download = calculate_speed(
        current.bytes_recv,
        previous_network.bytes_recv,
        elapsed,
    )

    upload = calculate_speed(
        current.bytes_sent,
        previous_network.bytes_sent,
        elapsed,
    )

    previous_network = current
    previous_network_time = now

    return {
        "download": download,
        "upload": upload,
    }


# ========================================
# 5. Swap I/O
# ========================================


def get_swap_info():
    global previous_swap, previous_swap_time

    current = psutil.swap_memory()
    now = time.monotonic()

    swap_in_speed = None
    swap_out_speed = None

    if previous_swap is not None:
        elapsed = now - previous_swap_time

        swap_in_speed = calculate_speed(
            current.sin,
            previous_swap.sin,
            elapsed,
        )

        swap_out_speed = calculate_speed(
            current.sout,
            previous_swap.sout,
            elapsed,
        )

    # 今回の測定値を保存
    previous_swap = current
    previous_swap_time = now

    return {
        "swap_total": bytes_to_gib(current.total),
        "swap_used": bytes_to_gib(current.used),
        "swap_percent": current.percent,
        "swap_in_speed": swap_in_speed,
        "swap_out_speed": swap_out_speed,
    }


# ========================================
# 6. macOS Memory Pressure
# ========================================


def get_memory_pressure():
    """macOSのメモリプレッシャーを取得する"""

    if sys.platform != "darwin":
        return "UNKNOWN"

    try:
        result = subprocess.run(
            [
                "/usr/sbin/sysctl",
                "-n",
                "kern.memorystatus_vm_pressure_level",
            ],
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        )

        level = int(result.stdout.strip())

        states = {
            1: "NORMAL",
            2: "WARN",
            4: "CRITICAL",
        }

        return states.get(level, "UNKNOWN")

    except (OSError, ValueError, subprocess.SubprocessError):
        return "UNKNOWN"


# ========================================
# 7. HTML・CSS・JavaScript
# ========================================


@app.get("/")
def home():
    """トップページを返す"""
    return FileResponse(BASE_DIR / "index.html")


@app.get("/style.css")
def get_css():
    """CSSファイルを返す"""
    return FileResponse(
        BASE_DIR / "style.css",
        media_type="text/css",
    )


@app.get("/script.js")
def get_javascript():
    """JavaScriptファイルを返す"""
    return FileResponse(
        BASE_DIR / "script.js",
        media_type="text/javascript",
    )


@app.get("/process_workspace.js")
def get_process_workspace_javascript():
    return FileResponse(BASE_DIR / "process_workspace.js", media_type="text/javascript")


@app.get("/analysis.js")
def get_analysis_javascript():
    return FileResponse(BASE_DIR / "analysis.js", media_type="text/javascript")


@app.get("/ai_analyzer.js")
def get_ai_javascript():
    return FileResponse(BASE_DIR / "ai_analyzer.js", media_type="text/javascript")


@app.get("/timeline.js")
def get_timeline_javascript():
    return FileResponse(BASE_DIR / "timeline.js", media_type="text/javascript")


@app.get("/security_review.js")
def get_security_review_javascript():
    return FileResponse(BASE_DIR / "security_review.js", media_type="text/javascript")


@app.get("/growth.js")
def get_growth_javascript():
    return FileResponse(BASE_DIR / "growth.js", media_type="text/javascript")


@app.get("/syscall.js")
def get_syscall_javascript():
    return FileResponse(BASE_DIR / "syscall.js", media_type="text/javascript")


@app.get("/process_tree.js")
def get_process_tree_javascript():
    return FileResponse(BASE_DIR / "process_tree.js", media_type="text/javascript")


@app.get("/history.js")
def get_history_javascript():
    return FileResponse(BASE_DIR / "history.js", media_type="text/javascript")


def history_recorder():
    recorder = getattr(app.state, "history", None)
    if recorder is None:
        raise HTTPException(status_code=503, detail="History not initialized")
    return recorder


@app.get("/api/history/status")
def history_status():
    return history_recorder().status()


@app.get("/api/history/system")
def history_system(
    seconds: int = Query(default=3600, ge=60, le=MAX_RANGE_SECONDS),
    end: float | None = Query(default=None, ge=0, le=253402300799),
    max_points: int = Query(default=360, ge=1, le=MAX_POINTS),
):
    end = time.time() if end is None else end
    if not math.isfinite(end):
        raise HTTPException(status_code=422, detail="Invalid history end time")
    try:
        return history_recorder().window(start=end - seconds, end=end, max_points=max_points)
    except HistoryUnavailable:
        raise HTTPException(status_code=503, detail="History unavailable")


# ========================================
# 8. システム情報API
# ========================================


def collect_system_info():
    """CPU・RAM・Swap・Disk・Networkを単一の収集スレッドで測定する。"""
    global system_cpu_ready

    # CPU使用率
    cpu = psutil.cpu_percent(interval=None)
    cores = psutil.cpu_percent(interval=None, percpu=True)
    if not system_cpu_ready:
        # psutilの初回の非ブロッキングCPU値には比較対象がない。
        cpu, cores = None, [None] * len(cores)
    system_cpu_ready = True

    # 物理メモリ
    memory = psutil.virtual_memory()

    # 各種I/O情報
    swap = get_swap_info()
    disk = get_disk_speed()
    network = get_network_speed()

    return {
        # CPU
        "cpu": cpu,
        "cores": cores,
        # RAM
        "memory": memory.percent,
        "memory_total": bytes_to_gib(memory.total),
        "memory_used": bytes_to_gib(memory.used),
        "memory_available": bytes_to_gib(memory.available),
        "memory_unavailable": bytes_to_gib(memory.total - memory.available),
        # Swap
        **swap,
        # Memory Pressure
        "memory_pressure": get_memory_pressure(),
        # Disk I/O
        "disk_read_speed": disk["read_speed"],
        "disk_write_speed": disk["write_speed"],
        # Network I/O
        "network_download_speed": network["download"],
        "network_upload_speed": network["upload"],
    }


# ========================================
# 9. プロセス情報API
# ========================================


def collect_processes():
    """
    プロセスごとのCPU・メモリ使用量を取得する。

    sort=cpu : CPU使用率順
    sort=rss : RSS使用量順
    """

    global previous_cpu_times

    processes = []
    current_cpu_times = {}

    # psutil may cache Process objects by PID. Refresh before each collection.
    psutil.process_iter.cache_clear()

    # OSから実行中のプロセスを列挙
    for proc in psutil.process_iter(
        [
            "pid",
            "name",
            "memory_percent",
            "memory_info",
            "create_time",
        ]
    ):
        try:
            info = proc.info

            # ----------------------------------------
            # CPU使用率の計算
            # ----------------------------------------

            cpu_times = proc.cpu_times()
            now = time.monotonic()
            cpu_total = cpu_times.user + cpu_times.system
            if info["create_time"] is None:
                continue
            if psutil.Process(info["pid"]).create_time() != info["create_time"]:
                continue

            # PIDの再利用を考慮して作成時刻も使う
            key = (
                info["pid"],
                info["create_time"],
            )

            previous = previous_cpu_times.get(key)

            cpu_percent = None

            if previous is not None:
                old_cpu, old_time = previous
                elapsed = now - old_time

                if elapsed > 0 and cpu_total >= old_cpu:
                    cpu_percent = (cpu_total - old_cpu) / elapsed * 100

            # 次回のCPU計算用に保存
            current_cpu_times[key] = (
                cpu_total,
                now,
            )

            # ----------------------------------------
            # RSS（物理メモリ使用量）
            # ----------------------------------------

            memory_info = info.get("memory_info")

            rss_mib = (
                round(memory_info.rss / MIB, 1) if memory_info is not None else None
            )

            # ----------------------------------------
            # プロセス情報を追加
            # ----------------------------------------

            processes.append(
                {
                    "pid": info["pid"],
                    "name": info["name"] or "Unknown",
                    # PIDの再利用を判定するための作成時刻
                    "create_time": info["create_time"],
                    "cpu": round(cpu_percent, 1) if cpu_percent is not None else None,
                    "memory": (round(info["memory_percent"], 1)
                               if info["memory_percent"] is not None else None),
                    "rss_mib": rss_mib,
                }
            )

        except (
            psutil.NoSuchProcess,
            psutil.AccessDenied,
            psutil.ZombieProcess,
        ):
            # 終了したプロセスや権限のないものは飛ばす
            continue

    # CPU時間の測定結果を更新
    previous_cpu_times = current_cpu_times

    return processes


@app.get("/api/system")
def get_system_info():
    snapshot = latest_sample("system")
    return {
        **snapshot.data,
        "sampled_at": snapshot.sampled_at,
        "sample_monotonic_ms": snapshot.monotonic * 1000,
    }


@app.get("/api/process-tree")
def get_process_tree():
    snapshot = latest_sample("process_tree")
    return {**snapshot.data, "sampled_at": snapshot.sampled_at,
            "sample_monotonic_ms": snapshot.monotonic * 1000}


@app.get("/api/processes")
def get_processes(sort: str = Query(default="cpu", pattern="^(cpu|rss)$")):
    snapshot = latest_sample("processes")
    key = "rss_mib" if sort == "rss" else "cpu"
    # Sort a new list: clients cannot mutate a shared sample or its baseline.
    return sorted(snapshot.data, key=lambda p: (p[key] is not None,
                  p[key] if p[key] is not None else 0), reverse=True)[:10]


def validate_pid(pid):
    if not 0 < pid <= 2**31 - 1:
        raise HTTPException(status_code=400, detail="Invalid PID")


def check_identity(pid, create_time):
    # Construct a fresh object: psutil.Process.create_time() may cache its result.
    if psutil.Process(pid).create_time() != create_time:
        raise HTTPException(status_code=409, detail="Process identity changed")


# ========================================
# 10. 個別プロセス監視API
# ========================================


@app.get("/api/processes/{pid}")
def get_process_detail(pid: int):
    """
    PIDを指定してプロセス情報を取得する。
    Top 10の順位には影響されない。
    """

    validate_pid(pid)
    try:
        # PIDを指定してプロセスを取得
        process = psutil.Process(pid)

        create_time = process.create_time()
        memory = process.memory_info()
        name = process.name()
        check_identity(pid, create_time)

        # ブラウザへJSON形式で返す
        return {
            "pid": pid,
            "name": name,
            "create_time": create_time,
            "rss_mib": round(memory.rss / MIB, 1),
        }

    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        # プロセスが終了した場合
        raise HTTPException(
            status_code=404,
            detail="Process not found",
        )

    except psutil.AccessDenied:
        # OSがアクセスを許可しなかった場合
        raise HTTPException(
            status_code=403,
            detail="Access denied",
        )


# ========================================
# 11. Process Inspector API
# ========================================


@app.get("/api/processes/{pid}/inspect")
def inspect_process(pid: int):
    """
    指定したPIDの詳細情報を取得する。
    Process Inspector画面で使用する。
    """

    validate_pid(pid)
    try:
        # PIDからプロセスオブジェクトを取得
        process = psutil.Process(pid)

        create_time = process.create_time()
        started = time.monotonic()
        # プロセスのメモリ情報
        memory = process.memory_info()

        # CPUの累積実行時間
        cpu_times = process.cpu_times()
        sampled_ms = (started + time.monotonic()) * 500
        name = process.name()
        status = process.status()
        thread_count = process.num_threads()
        check_identity(pid, create_time)

        # プロセスの詳細情報をJSONで返す
        return {
            "pid": pid,
            # プロセス名
            "name": name,
            # PID再利用を検出するための作成時刻
            "create_time": create_time,
            "sample_monotonic_ms": sampled_ms,
            # プロセスの状態
            "status": status,
            # 物理メモリ使用量（MiB）
            "rss_mib": round(memory.rss / MIB, 2),
            # 仮想メモリサイズ（MiB）
            "vms_mib": round(memory.vms / MIB, 2),
            # OSスレッド数
            "threads": thread_count,
            # 累積CPU時間（秒）
            "cpu_times": {
                "user": cpu_times.user,
                "system": cpu_times.system,
            },
        }

    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        # プロセスが存在しない場合
        raise HTTPException(
            status_code=404,
            detail="Process not found",
        )

    except psutil.AccessDenied:
        # macOSが情報取得を拒否した場合
        raise HTTPException(
            status_code=403,
            detail="Access denied",
        )


# ========================================
# 12. Thread Inspector（macOS libproc版）
# ========================================


@app.get("/api/processes/{pid}/threads")
def inspect_threads(pid: int):
    """
    C言語のlibprocヘルパーを呼び出して、
    指定プロセスのOSスレッド情報を取得する。
    """

    # PIDの簡単な入力検証
    validate_pid(pid)

    try:
        # プロセスの存在と基本情報を確認
        process = psutil.Process(pid)

        # PID再利用を検出するため、作成時刻を記録
        create_time = process.create_time()
        name = process.name()

        # C言語の実行ファイルを子プロセスとして起動
        # stdout: JSONデータ
        # stderr: エラーメッセージ
        if not NATIVE_HELPER_SLOTS.acquire(blocking=False):
            raise HTTPException(status_code=503, detail="Native helper busy")
        try:
            started = time.monotonic()
            result = subprocess.run(
                [str(LIBPROC_HELPER), str(pid)],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            sampled_ms = (started + time.monotonic()) * 500
        finally:
            NATIVE_HELPER_SLOTS.release()

        # Cプログラムが失敗した場合
        if result.returncode == 3:
            raise HTTPException(status_code=403, detail="Thread access denied")
        if result.returncode == 4:
            raise HTTPException(status_code=404, detail="Process not found")
        if result.returncode != 0:
            logger.warning("Native thread helper failed with exit code %s", result.returncode)
            raise HTTPException(status_code=502, detail="Native thread helper failed")

        # JSON文字列をPythonの辞書に変換
        data = json.loads(result.stdout)

        # Cヘルパーが返したPIDを確認
        if type(data["pid"]) is not int or data["pid"] != pid:
            raise HTTPException(
                status_code=502,
                detail="Helper returned a different PID",
            )

        # PIDが途中で再利用されていないか確認
        check_identity(pid, create_time)

        # 既存のJavaScriptが期待する形式に変換
        thread_list = []
        # 64-bit TIDs are strings on the wire (JavaScript Number is not exact).
        enumerated = data["thread_count"]
        threads = data["threads"]
        if (type(enumerated) is not int or not 0 <= enumerated <= 4096
                or not isinstance(threads, list) or len(threads) > enumerated):
            raise ValueError("Invalid thread list")
        seen = set()
        for thread in threads:
            tid = thread["id"]
            user, system = thread["user_time"], thread["system_time"]
            state = thread["run_state"]
            if (type(tid) is not int or not 0 < tid < 2**64 or tid in seen
                    or any(type(t) not in (int, float) or not math.isfinite(t) or t < 0
                           for t in (user, system))
                    or type(state) is not int):
                raise ValueError("Invalid thread record")
            seen.add(tid)
            thread_list.append({"tid": str(tid), "user_time": user,
                                "system_time": system, "run_state": state})

        return {
            "pid": pid,
            "name": name,
            "create_time": create_time,
            # 詳細取得できたスレッド数
            "thread_count": len(thread_list),
            # OSが列挙したスレッド数
            "enumerated_thread_count": enumerated,
            "possibly_truncated": enumerated == 4096,
            "sample_monotonic_ms": sampled_ms,
            "threads": thread_list,
        }

    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        raise HTTPException(
            status_code=404,
            detail="Process not found",
        )

    except psutil.AccessDenied:
        raise HTTPException(
            status_code=403,
            detail="Access denied",
        )

    except subprocess.TimeoutExpired:
        raise HTTPException(
            status_code=504,
            detail="libproc helper timed out",
        )

    except OSError:
        logger.warning("Could not launch native thread helper")
        raise HTTPException(status_code=503, detail="Native thread helper unavailable")

    except (json.JSONDecodeError, KeyError, TypeError, ValueError, OverflowError):
        raise HTTPException(
            status_code=502,
            detail="Invalid JSON from libproc helper",
        )


# ========================================
# 13. サーバープロセスの情報
# ========================================


@app.get("/api/debug/server")
def debug_server():
    """
    現在APIリクエストを処理している
    PythonプロセスのPIDを取得する。
    """

    return {
        "pid": os.getpid(),
        "ppid": os.getppid(),
    }

    # ========================================


# 14. サーバー自身のスレッド情報
# ========================================


@app.get("/api/debug/threads")
def debug_threads():
    """
    FastAPIサーバー自身のOSスレッドを取得する。
    """

    # 現在のプロセス自身を取得
    process = psutil.Process(os.getpid())

    # OSスレッド一覧を取得
    threads = process.threads()

    return {
        "pid": process.pid,
        "thread_count": len(threads),
        "threads": [
            {
                "tid": thread.id,
                "user_time": thread.user_time,
                "system_time": thread.system_time,
            }
            for thread in threads
        ],
    }


if __name__ == "__main__":
    import uvicorn
    # Single worker prevents duplicate collectors; never expose process data to the LAN.
    uvicorn.run(app, host="127.0.0.1", port=8000, proxy_headers=False)
