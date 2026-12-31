"""Short, bounded Linux/macOS smoke check; runs a temporary server, not Ollama."""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

import psutil


def run(seconds):
    root = Path(__file__).resolve().parents[1]
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
    url=f"http://127.0.0.1:{port}"
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def get(path):
        with opener.open(url+path,timeout=5) as r:
            return json.loads(r.read(2*1024*1024))
    with tempfile.TemporaryDirectory(prefix="imc-smoke-") as directory:
        env=dict(os.environ,IMC_HISTORY_DIR=directory,IMC_HISTORY_ENABLED="1",
                 IMC_HISTORY_INTERVAL="1")
        child=subprocess.Popen([sys.executable,"-m","uvicorn","app:app","--host","127.0.0.1",
                               "--port",str(port),"--no-proxy-headers"],cwd=root,env=env,
                               stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            deadline=time.monotonic()+10
            while True:
                if child.poll() is not None or time.monotonic()>deadline:
                    raise RuntimeError("Temporary server startup failed")
                try:
                    if get("/api/system").get("sampled_at"):
                        break
                except (OSError,ValueError):
                    time.sleep(.2)
            proc=psutil.Process(child.pid)
            start_rss=proc.memory_info().rss
            measurements=[]
            requests=0
            deadline=time.monotonic()+seconds
            def sample():
                system=get("/api/system")
                processes=get("/api/processes")
                tree=get("/api/process-tree")
                assert "sample_monotonic_ms" in system
                assert len(processes)<=10
                assert tree["process_count"]<=8192
                return 3
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                while time.monotonic()<deadline:
                    requests+=sum(pool.map(lambda _:sample(),range(2)))
                    measurements.append(proc.memory_info().rss)
                    time.sleep(.5)
            history=get("/api/history/system?seconds=60&max_points=60")
            if history["sample_count"]<=0:
                raise RuntimeError("No persisted system observations in temporary history")
            print(json.dumps({"seconds_requested":seconds,"api_requests":requests,
                "history_samples":history["sample_count"],"server_rss_initial_mib":round(start_rss/1024**2,2),
                "server_rss_observed_peak_mib":round(max(measurements+[start_rss])/1024**2,2),
                "qualification":"short smoke only; not a leak or performance verdict"}))
        finally:
            if child.poll() is None:
                child.terminate()
                try:child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill();child.wait(timeout=5)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds",type=int,default=15,choices=range(5,121),metavar="5..120")
    run(parser.parse_args().seconds)
