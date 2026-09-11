# Ansible — on-premise пилот (docker compose)

```
ansible-galaxy collection install -r requirements.yml
cp group_vars/proctoring/vault.yml.example group_vars/proctoring/vault.yml && ansible-vault encrypt group_vars/proctoring/vault.yml
ansible-playbook -i inventory/hosts.yml site.yml --ask-vault-pass
```

Что делает: Docker Engine + Compose v2, пользователь `proctoring`, код по версионному тегу в `/opt/proctoring`, `.env` из vault (`templates/env.j2`), `systemd` unit `proctoring.service` (`COMPOSE_PROFILES=monitoring`), cron бэкапов (binlog */15, full 01:30, restore-test вс 03:00), UFW (только 22/80/443; MySQL/Redis/MinIO/Grafana на 127.0.0.1), проверка `/api/v1/ready`. Все данные остаются в инфраструктуре заказчика (ТЗ §22).
Обновление: изменить `proctoring_version`/`proctoring_image_tag` → повторный запуск playbook (handler перезапускает службу; `stop -t 90` даёт API завершить запросы).
