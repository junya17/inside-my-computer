"""Bounded, metadata-only process socket helper (no DNS or packet capture)."""
import ipaddress
import json
import socket
import sys

import psutil

MAX_SOCKETS = 512
STATES = {
    "ESTABLISHED", "SYN_SENT", "SYN_RECV", "FIN_WAIT1", "FIN_WAIT2",
    "TIME_WAIT", "CLOSE", "CLOSE_WAIT", "LAST_ACK", "LISTEN", "CLOSING",
    "NONE", "DELETE_TCB", "BOUND",
}


def endpoint(address):
    if not address:
        return None
    ip, port = address
    if type(port) is not int or not 0 <= port <= 65535:
        raise ValueError("Invalid port")
    return {"address": str(ipaddress.ip_address(ip)), "port": port}


def collect(pid, process_factory=psutil.Process):
    connections = process_factory(pid).net_connections(kind="inet")
    rows = []
    # psutil produces the OS snapshot as a list; only bound exported records.
    for item in connections[:MAX_SOCKETS]:
        family = {socket.AF_INET: "IPv4", socket.AF_INET6: "IPv6"}.get(item.family)
        protocol = {socket.SOCK_STREAM: "TCP", socket.SOCK_DGRAM: "UDP"}.get(item.type)
        if family is None or protocol is None:
            continue
        try:
            status = item.status if item.status in STATES else "UNKNOWN"
            rows.append({
                "family": family, "protocol": protocol,
                "fd": item.fd if type(item.fd) is int and 0 <= item.fd < 2**31 else None,
                "local": endpoint(item.laddr), "remote": endpoint(item.raddr),
                "state": status if protocol == "TCP" else "NONE",
            })
        except (ValueError, TypeError):
            # Retain valid records when an endpoint disappears or is incomplete.
            continue
    return {
        "pid": pid, "enumerated_count": len(connections), "sockets": rows,
        "possibly_truncated": len(connections) > MAX_SOCKETS or len(rows) < len(connections),
    }


def main():
    if len(sys.argv) != 2 or not sys.argv[1].isascii() or not sys.argv[1].isdigit():
        return 2
    try:
        pid = int(sys.argv[1])
        if not 0 < pid <= 2**31 - 1:
            return 2
        print(json.dumps(collect(pid), allow_nan=False))
    except psutil.AccessDenied:
        return 3
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        return 4
    except (ValueError, TypeError, OSError, OverflowError):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
