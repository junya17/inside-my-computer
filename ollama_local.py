"""Bounded child process for fixed loopback Ollama JSON requests.

No environment proxy, redirects, arbitrary host, model download, authentication,
tools, command execution, or logging of prompt/output. Parent enforces deadline.
"""
import http.client
import json
import re
import sys

MODELS = {"qwen2.5:3b", "qwen2.5-coder:3b", "llama3.2:3b"}
MAX_TAGS = 256 * 1024
MAX_REPLY = 64 * 1024


def call(method, path, payload=None, *, limit):
    if (method, path) not in {("GET", "/api/tags"), ("POST", "/api/chat")}:
        raise ValueError("Unsupported request")
    conn = http.client.HTTPConnection("127.0.0.1", 11434, timeout=45)
    try:
        body = json.dumps(payload).encode() if payload is not None else None
        conn.request(method, path, body=body,
                     headers={"Content-Type": "application/json", "Accept": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise OSError("Local model request failed")
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("Response limit exceeded")
        return json.loads(raw)
    finally:
        conn.close()


def installed_local(tags, model):
    if model not in MODELS or not isinstance(tags, dict) or not isinstance(tags.get("models"), list):
        return False
    matches = [row for row in tags["models"] if isinstance(row, dict) and row.get("name") == model]
    if len(matches) != 1:
        return False
    row = matches[0]
    return (row.get("model", model) == model and not row.get("remote_model") and
            not row.get("remote_host") and type(row.get("size")) is int and row["size"] > 0 and
            isinstance(row.get("digest"), str) and bool(re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}",row["digest"])))


def main():
    try:
        request = json.loads(sys.stdin.read(65537))
        model = request["model"]
        if model not in MODELS:
            return 3
        if not installed_local(call("GET", "/api/tags", limit=MAX_TAGS), model):
            return 3
        response = call("POST", "/api/chat", request, limit=MAX_REPLY)
        if (response.get("done") is not True or response.get("model") != model or
                response.get("done_reason") == "length" or response.get("message", {}).get("tool_calls")):
            return 2
        content = response["message"]["content"]
        if not isinstance(content, str) or len(content.encode()) > MAX_REPLY:
            return 2
        sys.stdout.write(content)
        return 0
    except (OSError, http.client.HTTPException):
        return 3
    except (ValueError, KeyError, TypeError, AttributeError):
        return 2


if __name__ == "__main__":
    sys.exit(main())
