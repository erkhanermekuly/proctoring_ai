"""Expose non-sensitive operational state through node-exporter textfiles."""
from pathlib import Path
import ssl
import subprocess
import time

root = Path(__file__).resolve().parents[2]
# Read the certificate served locally; verifies actual deployed expiry, not a stale file.
result = subprocess.run(['openssl', 's_client', '-connect', '127.0.0.1:443', '-servername', 'proctor.kaztbu.edu.kz'], input='', capture_output=True, text=True, timeout=10)
start = result.stdout.index("-----BEGIN CERTIFICATE-----")
end = result.stdout.index("-----END CERTIFICATE-----", start) + len("-----END CERTIFICATE-----")
pem = result.stdout[start:end]
result = subprocess.run(['openssl', 'x509', '-noout', '-enddate'], input=pem, capture_output=True, text=True, check=True)
expires = ssl.cert_time_to_seconds(result.stdout.strip().split('=', 1)[1])
p = root / '.ops/metrics/ops_state.prom'
tmp = p.with_suffix('.tmp')
tmp.write_text(f'proctoring_tls_not_after_timestamp_seconds {expires}\nproctoring_ops_metrics_timestamp_seconds {int(time.time())}\n')
tmp.chmod(0o644)
tmp.replace(p)
