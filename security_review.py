"""Local review signals derived from already-validated socket metadata.

These are observation categories, not a reputation service or threat verdict.
No new connections, DNS requests, packet capture or endpoint probing.
"""
import ipaddress


def address_scope(value):
    addr = ipaddress.ip_address(value)
    # IPv4-mapped IPv6 must retain the embedded IPv4 address semantics.
    addr = getattr(addr, "ipv4_mapped", None) or addr
    if addr.is_unspecified:
        return "wildcard"
    if addr.is_loopback:
        return "loopback"
    if addr.is_multicast:
        return "multicast"
    if addr.is_link_local:
        return "link_local"
    if addr.is_global and not addr.is_reserved and not getattr(addr, "is_site_local", False):
        return "global_unicast"
    return "non_global"


def review_network(data):
    """Return unique endpoint observations; no socket payload or FD numbers."""
    observations = {}
    for row in data["sockets"]:
        protocol = row["protocol"]
        local, remote = row["local"], row["remote"]
        if protocol == "TCP" and row["state"] == "LISTEN" and local:
            scope = address_scope(local["address"])
            if scope != "loopback":
                kind = "non_loopback_listener"
                endpoint = local
            else:
                continue
        elif remote and ((protocol == "TCP" and row["state"] == "ESTABLISHED")
                         or protocol == "UDP"):
            scope = address_scope(remote["address"])
            if scope != "global_unicast":
                continue
            kind = "global_remote"
            endpoint = remote
        else:
            continue
        key = (kind, protocol, endpoint["address"], endpoint["port"])
        observations[key] = {"kind": kind, "protocol": protocol, "scope": scope,
                             "address": endpoint["address"], "port": endpoint["port"]}
    return {"observations": [observations[key] for key in sorted(observations)],
            "possibly_truncated": data["possibly_truncated"],
            "socket_count": data["socket_count"],
            "enumerated_count": data["enumerated_count"]}
