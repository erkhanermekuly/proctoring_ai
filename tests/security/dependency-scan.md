# Dependency scanning / SBOM (ТЗ §26)

| Слой | Инструмент | Где | Политика |
|---|---|---|---|
| Python (api/worker/services) | `pip-audit` (по `uv export`), `bandit` (SAST) | CI job `security` | FAIL при любой известной CVE с fix; `--ignore-vuln` только с обоснованием в PR |
| Node (web/packages) | `npm audit --audit-level=high` | CI `security` | FAIL при high/critical |
| Файловая система репо (deps + IaC + secrets) | `trivy fs` (vuln, misconfig, secret) → SARIF в GitHub Security | CI `security` | FAIL HIGH/CRITICAL (fixed only) |
| Docker-образы api/worker/web | `trivy image` по digest | CI `build` | FAIL HIGH/CRITICAL; базовые образы `python:3.12-slim`, `nginx:1.27-alpine`, `node:18-alpine` обновляет Dependabot |
| SBOM | `anchore/sbom-action` (SPDX JSON) на каждый образ, артефакт 90 дней | CI `build` | прикладывается к релизу; хранить вместе с digest |
| Секреты в истории | `gitleaks` (CI + pre-commit) | CI `security`, `.pre-commit-config.yaml` | FAIL |
| SAST правила проекта | `semgrep` (`tests/security/semgrep/*.yml` + `p/owasp-top-ten`) | CI `security` | WARN (не блокирует до стабилизации правил) |
| Обновления | Dependabot: pip, npm, docker, github-actions, terraform (еженедельно) | `.github/dependabot.yml` | группировка minor/patch; `onnxruntime-web`/`@mediapipe/tasks-vision` — только вручную вместе с model card |

Локально: `cd apps/api && uv run pip-audit`, `npm audit`, `docker run --rm -v $PWD:/src aquasec/trivy fs /src`. Runtime-мониторинг образов в кластере — `trivy-operator` (опционально).

Процесс: критические уязвимости (CVSS ≥ 9) — hotfix-релиз ≤ 72 ч; high — в ближайший релиз; отчёт SBOM/скан прикладывается к чек-листу готовности production (ТЗ §31).
