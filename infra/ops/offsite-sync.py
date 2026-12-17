"""Upload the encrypted backup tree; no automatic offsite deletion.

S3 uses the installed API venv's minio SDK; SSH uses pinned host keys.
Mark success only after every upload completes. A disabled target is not success.
"""
import os
from pathlib import Path
import subprocess
import sys
import time


def metric(name, value):
    path = Path(os.environ['BACKUP_METRICS_DIR']) / 'offsite.prom'
    tmp = path.with_suffix('.tmp')
    tmp.write_text(f'proctoring_offsite_backup_configured {int(name != "disabled")}\n'
                   f'proctoring_offsite_backup_last_success_timestamp_seconds {value}\n')
    tmp.chmod(0o644)
    tmp.replace(path)


def main():
    mode = os.getenv('BACKUP_OFFSITE_MODE', 'disabled')
    if mode == 'disabled':
        metric(mode, 0)
        print('Offsite backup DISABLED: destination not configured', file=sys.stderr)
        return 0
    root = Path(os.environ['BACKUP_ROOT']).resolve()
    if mode == 'ssh':
        host = os.environ['BACKUP_SSH_HOST']
        user = os.environ['BACKUP_SSH_USER']
        target = os.environ['BACKUP_SSH_PATH']
        # Restrict remote shell input; rsync --protect-args protects remote paths.
        if not host or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-' for c in host):
            raise ValueError('Invalid SSH hostname')
        if not user or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-' for c in user):
            raise ValueError('Invalid SSH user')
        if not target.startswith('/') or '\n' in target:
            raise ValueError('Remote path must be absolute')
        import shlex
        ssh = ['ssh', '-p', str(int(os.getenv('BACKUP_SSH_PORT', '22'))), '-i',
               os.environ['BACKUP_SSH_IDENTITY_FILE'], '-o', 'BatchMode=yes', '-o',
               'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + os.environ['BACKUP_SSH_KNOWN_HOSTS_FILE']]
        subprocess.run(['rsync', '-a', '--protect-args', '--exclude=*.part', '--exclude=.backup.lock',
                        '-e', shlex.join(ssh), str(root) + '/', f'{user}@{host}:{target}/'], check=True)
    elif mode == 's3':
        # Re-exec with the project's pinned SDK, without shell interpolation.
        if not os.environ.get('OPS_SDK_READY'):
            env = dict(os.environ, OPS_SDK_READY='1')
            os.execve(str(Path(__file__).resolve().parents[2] / 'apps/api/.venv/bin/python'),
                      ['python', str(Path(__file__).resolve())], env)
        from minio import Minio
        from urllib.parse import urlsplit
        endpoint = urlsplit(os.environ['BACKUP_S3_ENDPOINT'])
        if endpoint.scheme != 'https' or not endpoint.netloc or endpoint.path not in ('', '/'):
            raise ValueError('S3 endpoint must use HTTPS')
        client = Minio(endpoint.netloc, access_key=os.environ['BACKUP_S3_ACCESS_KEY'],
                       secret_key=os.environ['BACKUP_S3_SECRET_KEY'], secure=True)
        bucket = os.environ['BACKUP_S3_BUCKET']
        # Content-addressed blobs and closed binlogs are immutable. Stamps/manifests are
        # small and uploaded every run; never infer success just from matching sizes.
        for path in sorted(root.rglob('*')):
            if not path.is_file() or path.is_symlink() or path.name.startswith('.') or path.name.endswith('.part'):
                continue
            key = 'kazutb-proctoring/' + path.relative_to(root).as_posix()
            if path.suffix == '.age':
                try:
                    remote = client.stat_object(bucket, key)
                    if remote.size == path.stat().st_size:
                        continue
                except Exception as exc:
                    if getattr(exc, 'code', '') not in ('NoSuchKey', 'NoSuchObject'):
                        raise
            client.fput_object(bucket, key, str(path))
    else:
        raise ValueError('Unsupported offsite mode')
    metric(mode, int(time.time()))
    print('Encrypted offsite upload completed; remote retention must be configured separately')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        # Do not leak SDK request URLs, bucket names or credentials to cron logs.
        print('Offsite upload failed; inspect protected configuration and provider availability', file=sys.stderr)
        sys.exit(1)
