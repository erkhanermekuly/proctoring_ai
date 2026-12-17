#!/usr/bin/env bash
# Disposable Git repository and Docker double. No access to the Docker daemon.
set -euo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'python3 -I -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$tmp"' EXIT
mkdir -p "$tmp"/{bin,source/infra/{docker,release},source/.ops/secrets}
cp "$repo"/infra/release/{make,load}-bundle.sh "$tmp/source/infra/release/"
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1" in
  compose)
    root="$(dirname "$5")/../.."
    test -f "$root/infra/docker/compose.yml"
    test ! -e "$root/.ops"
    test ! -e "$root/.env"
    if [[ "$*" == *"config --images"* ]]; then echo test:1; fi ;;
  image) echo sha256:test ;;
  save) echo test-image ;;
  load) grep -qx test-image ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$tmp/bin/docker"
export PATH="$tmp/bin:$PATH"
cd "$tmp/source"
git init -q
printf '.ops/\n.env\n' > .gitignore
touch .ops/secrets/key infra/docker/compose.yml
echo APP_VERSION=1 > .env
git add .gitignore infra
git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -qm fixture
infra/release/make-bundle.sh "$tmp/out"
infra/release/load-bundle.sh "$tmp/out"
tar -tzf "$tmp/out/proctoring-src-1.tar.gz" > "$tmp/list"
if grep -Eq '(^|/)(\.git|\.env|\.ops)(/|$)' "$tmp/list"; then exit 1; fi
cp "$tmp/out/proctoring-images-1.tar.gz" "$tmp/out/proctoring-images-0.tar.gz"
if infra/release/load-bundle.sh "$tmp/out"; then exit 1; fi
echo changed >> infra/docker/compose.yml
if infra/release/make-bundle.sh "$tmp/dirty"; then exit 1; fi
echo 'Bundle isolation and rejection tests passed'
