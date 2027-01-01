#!/usr/bin/env python3
"""yuluo-client 的调试用 WebSocket + 静态资源 stub。

用途：本机没有 yuluo 服务端时，让 Instance 窗口能收到 data / message 并测试发送、
ContentObject 文本/图片/文件渲染。
只实现本客户端用到的协议子集，不模拟鉴权、历史与模块。

消息里的图片 `res` 使用同端口 HTTP 路径（例如 /test_image_1.png），
服务端会从本脚本所在目录读取同名素材文件。

运行：
    python3 client/test/res/stub_ws.py

客户端默认连接 ws://127.0.0.1:5172/api/ws。
"""

from __future__ import annotations

import base64
import hashlib
import json
import socket
import struct
import threading
import time
from pathlib import Path

HOST = "127.0.0.1"
PORT = 5172
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
RESOURCE_DIR = Path(__file__).resolve().parent
MIME_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
}


def text_content(text: str) -> dict:
    """protocol/message.ts 的 ContentObjectText。"""
    return {"type": "text", "content": text}


def image_content(name: str, res: str, tags: list[str]) -> dict:
    """protocol/message.ts 的 ContentObjectImage（external + subtype=image）。"""
    return {
        "type": "external",
        "subtype": "image",
        "icon": res,
        "res": res,
        "name": name,
        "desc": None,
        "tags": tags,
    }


def file_content(name: str, res: str, ref: str, desc: str, tags: list[str]) -> dict:
    """protocol/message.ts 的 ContentObjectFile（external + subtype=file）。"""
    return {
        "type": "external",
        "subtype": "file",
        "icon": res,
        "res": res,
        "name": name,
        "desc": desc,
        "tags": tags,
        "ref": ref,
    }

# 让 UI 有内容可渲染：state=run、状态栏、一个 modules 示例。
INSTANCE_PATH = ["inst", "linghe"]
INSTANCE_DATA = {
    "agent": ["linghe"],
    "state": "run",
    "modules": {"emotion": ["emotion", ["inst", "linghe", "modules", "emotion"]]},
    "statusData": {"type": "think", "message": "整理今天的记忆", "meta": None},
}
INITIAL_MESSAGES = [
    {"role": "instance", "content": text_content("你好，我是 Linghe。")},
    {
        "role": "instance",
        "content": text_content("今天的关键词是「整理」。\n第二行保留换行。"),
    },
    {
        "role": "instance",
        "content": {
            "type": "array",
            "content": [
                text_content("这是一张测试图片："),
                image_content("测试图片 1.png", "/test_image_1.png", ["测试", "图片"]),
            ],
        },
    },
    {
        "role": "instance",
        "content": image_content("测试图片 2.png", "/test_image_2.png", ["外部", "素材"]),
    },
    {
        "role": "instance",
        "content": file_content(
            "测试文件 3.png",
            "/test_image_3.png",
            "test_image_3.png",
            "文件类型的外部内容",
            ["文件"],
        ),
    },
    {"role": "user", "content": text_content("帮我看看今天的记忆")},
    {
        "role": "info",
        "content": {
            "type": "array",
            "content": [text_content("[系统] 已连接到实例"), {"type": "empty"}],
        },
    },
]


def recv_exact(conn: socket.socket, size: int) -> bytes | None:
    data = b""
    while len(data) < size:
        chunk = conn.recv(size - len(data))
        if not chunk:
            return None
        data += chunk
    return data


def send_text(conn: socket.socket, text: str) -> None:
    payload = text.encode("utf-8")
    header = bytearray([0x81])  # FIN + text frame
    length = len(payload)
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header += struct.pack(">H", length)
    else:
        header.append(127)
        header += struct.pack(">Q", length)
    conn.sendall(bytes(header) + payload)


def recv_frame(conn: socket.socket):
    head = recv_exact(conn, 2)
    if head is None:
        return None
    first, second = head[0], head[1]
    opcode = first & 0x0F
    masked = (second & 0x80) != 0
    length = second & 0x7F
    if length == 126:
        raw = recv_exact(conn, 2)
        if raw is None:
            return None
        length = struct.unpack(">H", raw)[0]
    elif length == 127:
        raw = recv_exact(conn, 8)
        if raw is None:
            return None
        length = struct.unpack(">Q", raw)[0]
    mask = recv_exact(conn, 4) if masked else b""
    payload = recv_exact(conn, length) if length else b""
    if payload is None:
        return None
    if masked and mask:
        payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
    return opcode, payload


def send_http_error(conn: socket.socket, status: int, message: str) -> None:
    body = message.encode("utf-8")
    response = (
        f"HTTP/1.1 {status} {message}\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode("latin-1") + body
    conn.sendall(response)


def serve_http(conn: socket.socket, request: bytes) -> None:
    """处理普通 HTTP GET，为 `res` 提供同源的测试图片素材。"""
    request_line = request.split(b"\r\n", 1)[0].decode("latin-1")
    parts = request_line.split()
    if len(parts) < 2:
        send_http_error(conn, 400, "Bad Request")
        return

    method, target = parts[0].upper(), parts[1]
    path = target.split("?", 1)[0].split("#", 1)[0]
    name = path.lstrip("/")
    if name.startswith("api/res/"):
        name = name[8:]
    file_path = (RESOURCE_DIR / name).resolve()

    if method not in {"GET", "HEAD"}:
        send_http_error(conn, 405, "Method Not Allowed")
        return
    if (
        not file_path.is_relative_to(RESOURCE_DIR)
        or not file_path.is_file()
        or file_path.suffix.lower() not in MIME_TYPES
    ):
        send_http_error(conn, 404, "Not Found")
        return

    body = file_path.read_bytes()
    content_type = MIME_TYPES[file_path.suffix.lower()]
    headers = (
        "HTTP/1.1 200 OK\r\n"
        f"Content-Type: {content_type}\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode("latin-1")
    conn.sendall(headers)
    if method == "GET":
        conn.sendall(body)


def handle_client(conn: socket.socket) -> None:
    send_lock = threading.Lock()

    def send_locked(text: str) -> None:
        with send_lock:
            send_text(conn, text)

    try:
        request = b""
        while b"\r\n\r\n" not in request:
            chunk = conn.recv(4096)
            if not chunk:
                return
            request += chunk

        if b"sec-websocket-key" not in request.lower():
            serve_http(conn, request)
            return

        key = None
        for line in request.split(b"\r\n"):
            if line.lower().startswith(b"sec-websocket-key"):
                key = line.split(b":", 1)[1].strip()
                break
        if key is None:
            return

        accept = base64.b64encode(hashlib.sha1(key + WS_GUID.encode()).digest()).decode()
        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        conn.sendall(response.encode())

        def reader() -> None:
            """处理客户端发来的 attach/invoke，并回应 invoke。"""
            try:
                while True:
                    frame = recv_frame(conn)
                    if frame is None:
                        return
                    opcode, payload = frame
                    if opcode == 8:  # close
                        return
                    if opcode == 9:  # ping
                        with send_lock:
                            conn.sendall(bytes([0x8A, len(payload)]) + payload)
                        continue
                    if opcode != 1:
                        continue
                    try:
                        message = json.loads(payload.decode("utf-8"))
                    except Exception:
                        continue
                    if message.get("type") == "invoke" and message.get("name") == "message":
                        text = str(message.get("args", [""])[0])
                        print(f"invoke message: {text}", flush=True)
                        time.sleep(0.2)
                        send_locked(json.dumps({
                            "type": "event",
                            "path": message.get("path", INSTANCE_PATH),
                            "event": "message",
                            "args": [{
                                "role": "instance",
                                "content": text_content(f"收到：{text}"),
                            }],
                        }, ensure_ascii=False))
            except Exception as error:
                print(f"reader error: {error}", flush=True)

        threading.Thread(target=reader, daemon=True).start()

        send_locked(json.dumps({
            "type": "data", "path": INSTANCE_PATH, "data": INSTANCE_DATA,
        }, ensure_ascii=False))

        for message in INITIAL_MESSAGES:
            time.sleep(0.15)
            send_locked(json.dumps({
                "type": "event",
                "path": INSTANCE_PATH,
                "event": "message",
                "args": [message],
            }, ensure_ascii=False))

        # 客户端 15s 收不到任何消息会判定心跳超时；这里周期性发 JSON ping。
        while True:
            time.sleep(5)
            send_locked(json.dumps({"type": "ping"}))
    except Exception as error:
        print(f"handler error: {error}", flush=True)
    finally:
        try:
            conn.close()
        except OSError:
            pass


def main() -> None:
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((HOST, PORT))
    server.listen(8)
    print(f"stub ws/http listening on {HOST}:{PORT}", flush=True)
    while True:
        conn, address = server.accept()
        print(f"client {address}", flush=True)
        threading.Thread(target=handle_client, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
