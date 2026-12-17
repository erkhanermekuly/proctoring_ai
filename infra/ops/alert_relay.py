"""Authenticated Alertmanager -> durable, PII-free ntfy delivery.

The topic is a bearer secret. Never log topic, URLs, incoming payloads or HTTP bodies.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_BODY = 256 * 1024
DESCRIPTIONS = {
    "OpsDeliveryTest": "Проверка доставки технических уведомлений",
    "HostDiskSpaceLow": "На сервере мало свободного места",
    "HostDiskSpaceCritical": "Свободное место критически мало",
    "ProctoringApiDown": "API недоступен",
    "ProctoringWorkerDown": "Фоновый обработчик недоступен",
    "ProctoringWorkerHeartbeatStale": "Фоновый обработчик давно не завершал цикл",
    "ProctoringBackupTooOld": "Резервная копия устарела",
    "ProctoringBackupMetricMissing": "Нет подтверждения резервного копирования",
    "ProctoringOffsiteBackupStale": "Внешняя копия не подтверждена",
    "ProctoringTLSExpirySoon": "Сертификат TLS скоро истекает",
    "ProctoringAlertDeliveryBacklog": "Есть недоставленные уведомления",
}


def format_alert(payload: dict) -> tuple[str, int, str]:
    status = "resolved" if payload.get("status") == "resolved" else "firing"
    alerts = payload.get("alerts", [])
    if not isinstance(alerts, list) or not alerts:
        raise ValueError("alerts must be a non-empty list")
    lines = ["KazUTB Proctoring: " + ("восстановлено" if status == "resolved" else "внимание")]
    critical = False
    for alert in alerts[:12]:
        labels = alert.get("labels", {}) if isinstance(alert, dict) else {}
        name = str(labels.get("alertname", "TechnicalAlert"))
        name = "".join(c for c in name if c.isascii() and (c.isalnum() or c in "_-"))[:80]
        severity = labels.get("severity", "warning")
        critical |= severity == "critical"
        # Deliberately do not forward annotations, labels, URLs, paths or student identifiers.
        lines.append(f"{name}: {DESCRIPTIONS.get(name, 'Требуется проверка технического состояния')}")
    if len(alerts) > 12:
        lines.append(f"Всего сигналов в группе: {len(alerts)}")
    text = "\n".join(lines).encode()[:3600].decode(errors="ignore")
    priority = 2 if status == "resolved" else 5 if critical else 4
    fingerprint = hashlib.sha256(f"{status}:{text}:{int(time.time()) // 600}".encode()).hexdigest()
    return text, priority, fingerprint


class Queue:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY, fingerprint TEXT UNIQUE, message TEXT, priority INTEGER,
                created REAL, next_attempt REAL, attempts INTEGER DEFAULT 0,
                delivered REAL, provider_id TEXT, error TEXT)""")

    def connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.path, timeout=10)

    def enqueue(self, message: str, priority: int, fingerprint: str) -> None:
        now = time.time()
        with self.connect() as db:
            db.execute("DELETE FROM notifications WHERE delivered < ?", (now - 15 * 86400,))
            if db.execute("SELECT COUNT(*) FROM notifications WHERE delivered IS NULL").fetchone()[0] >= 1000:
                raise RuntimeError("queue is full")
            db.execute("INSERT OR IGNORE INTO notifications (fingerprint,message,priority,created,next_attempt) VALUES (?,?,?,?,?)",
                       (fingerprint, message, priority, now, now))

    def pending(self) -> tuple | None:
        with self.connect() as db:
            return db.execute("SELECT id,message,priority,attempts FROM notifications WHERE delivered IS NULL AND next_attempt<=? ORDER BY id LIMIT 1", (time.time(),)).fetchone()

    def delivered(self, item_id: int, provider_id: str) -> None:
        with self.connect() as db:
            db.execute("UPDATE notifications SET delivered=?,provider_id=?,error=NULL WHERE id=?", (time.time(), provider_id, item_id))

    def failed(self, item_id: int, attempts: int, code: str, delay: float) -> None:
        with self.connect() as db:
            db.execute("UPDATE notifications SET attempts=?,error=?,next_attempt=? WHERE id=?", (attempts + 1, code, time.time() + delay, item_id))

    def metrics(self) -> str:
        with self.connect() as db:
            pending, delivered, success, failures = db.execute("SELECT SUM(delivered IS NULL),SUM(delivered IS NOT NULL),MAX(delivered),SUM(attempts) FROM notifications").fetchone()
        return (f"proctoring_alert_delivery_pending {pending or 0}\n"
                f"proctoring_alert_delivery_total {delivered or 0}\n"
                f"proctoring_alert_delivery_last_success_timestamp_seconds {success or 0}\n"
                f"proctoring_alert_delivery_failures_total {failures or 0}\n")


def deliver(queue: Queue, topic: str, opener=urllib.request.urlopen) -> bool:
    item = queue.pending()
    if item is None:
        return False
    item_id, message, priority, attempts = item
    body = json.dumps({"topic": topic, "title": "KazUTB Proctoring", "message": message,
                       "priority": priority, "tags": ["white_check_mark" if priority == 2 else "warning"]}).encode()
    request = urllib.request.Request("https://ntfy.sh", data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with opener(request, timeout=15) as response:
            result = json.loads(response.read(65536))
            if not isinstance(result.get("id"), str):
                raise ValueError("missing delivery identifier")
        queue.delivered(item_id, result["id"])
    except urllib.error.HTTPError as error:
        delay = min(3600, 10 * 2 ** min(attempts, 8))
        if error.code == 429:
            try:
                delay = max(delay, min(3600, float(error.headers.get("Retry-After", "60"))))
            except ValueError:
                delay = max(delay, 60)
        queue.failed(item_id, attempts, f"HTTP_{error.code}", delay)
    except Exception:
        queue.failed(item_id, attempts, "DELIVERY_UNAVAILABLE", min(3600, 10 * 2 ** min(attempts, 8)))
    return True


def handler_for(queue: Queue, token: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def reply(self, code: int, body: bytes, content_type="application/json"):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/healthz":
                self.reply(200, b'{"status":"ok"}')
            elif self.path == "/metrics":
                self.reply(200, queue.metrics().encode(), "text/plain; version=0.0.4")
            else:
                self.reply(404, b'{}')

        def do_POST(self):
            if self.path != "/webhook":
                self.reply(404, b'{}')
                return
            if not hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {token}"):
                self.reply(401, b'{}')
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self.reply(400, b'{}')
                return
            if not 0 < length <= MAX_BODY:
                self.reply(413, b'{}')
                return
            try:
                payload = json.loads(self.rfile.read(length))
                queue.enqueue(*format_alert(payload))
            except (ValueError, TypeError, AttributeError):
                self.reply(400, b'{}')
                return
            except Exception:
                self.reply(503, b'{}')
                return
            self.reply(202, b'{"queued":true}')
    return Handler


def main():
    token = Path(os.environ.get("ALERT_TOKEN_FILE", "/run/secrets/relay-token")).read_text().strip()
    topic = Path(os.environ.get("NTFY_TOPIC_FILE", "/run/secrets/ntfy-topic")).read_text().strip()
    if len(token) < 32 or len(topic) < 32:
        raise SystemExit("notification secrets are missing")
    queue = Queue(Path(os.environ.get("ALERT_QUEUE_PATH", "/data/queue.sqlite3")))
    def sender():
        while True:
            try:
                if not deliver(queue, topic):
                    time.sleep(2)
            except Exception:
                time.sleep(5)
    threading.Thread(target=sender, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", 8085), handler_for(queue, token)).serve_forever()


if __name__ == "__main__":
    main()
