# tests/security (ТЗ §22, §29, §31)

| Файл | Назначение |
|---|---|
| `asvs-checklist.md` | OWASP ASVS L2 → реализация со ссылками на `apps/api/app/core/*` и инфраструктуру |
| `dependency-scan.md` | SCA/SBOM политика: pip-audit, npm audit, trivy, gitleaks, Dependabot |
| `zap-baseline.conf`, `run-dast.sh` | DAST: OWASP ZAP baseline + API scan по OpenAPI (`TARGET=http://localhost:8080 bash tests/security/run-dast.sh`) |
| `headers-check.sh` | Быстрая проверка security headers, закрытости `/metrics`, CORS |
| `semgrep/*.yml` | Проектные SAST-правила (RBAC, UTC, токены в логах, presign TTL, XSS/WS во фронтенде) — `semgrep --config tests/security/semgrep apps packages` |
| `pentest-scope.md` | Scope и приоритетные векторы пентеста перед production |
