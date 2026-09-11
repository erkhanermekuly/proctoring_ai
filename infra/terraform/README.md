# Terraform (ТЗ §26 IaC)

Скелет: namespace (+ ResourceQuota/LimitRange/PSS restricted) → data tier (MySQL 8.4 с binlog/GTID, Redis 7 (Sentinel в medium/large), MinIO standalone/distributed с bucket'ами и lifecycle) → секрет приложения → Helm-чарт `infra/helm/proctoring` с профилем ТЗ §24.

```
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars      # заполнить domain, image_tag/digests, profile
terraform init
terraform plan  -var environment=staging
terraform apply -var environment=staging
```

- Профили: `-var profile=pilot|medium|large` → `values-medium.yaml` / `values-large.yaml` чарта.
- Managed-сервисы (RDS/Cloud SQL/ElastiCache/S3): замените модули `mysql|redis|minio` на ресурсы провайдера, сохранив outputs (`host`, `endpoint`, `password`…).
- On-premise без Kubernetes: Ansible `infra/ansible/site.yml` (docker compose).
- Secrets: Terraform создаёт `proctoring-secrets` из outputs модулей; в production рекомендуется `secrets.externalSecrets.enabled=true` (Vault) и `deploy_app=false` c CD через `cd.yml`.
- State: включите S3/MinIO backend с блокировкой (см. `versions.tf`).
- `latest` для `image_tag` отклоняется валидацией (ТЗ §26).
