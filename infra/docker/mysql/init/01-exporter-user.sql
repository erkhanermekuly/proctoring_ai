-- Учётная запись для mysqld-exporter (только чтение статистики). Пароль синхронизировать с MYSQL_EXPORTER_PASSWORD.
CREATE USER IF NOT EXISTS 'exporter'@'%' IDENTIFIED BY 'change-me-exporter' WITH MAX_USER_CONNECTIONS 3;
GRANT PROCESS, REPLICATION CLIENT, SELECT ON *.* TO 'exporter'@'%';
-- Учётная запись для бэкапов (mysqldump + binlog, ТЗ §26)
CREATE USER IF NOT EXISTS 'backup'@'%' IDENTIFIED BY 'change-me-backup';
GRANT SELECT, SHOW VIEW, EVENT, TRIGGER, LOCK TABLES, RELOAD, PROCESS, REPLICATION CLIENT, BACKUP_ADMIN ON *.* TO 'backup'@'%';
FLUSH PRIVILEGES;
