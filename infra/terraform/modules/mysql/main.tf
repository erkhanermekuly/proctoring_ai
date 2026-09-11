# MySQL 8.4 через bitnami/mysql (pilot: standalone; medium/large: primary + replica, ТЗ §24).
# Для managed (RDS/Cloud SQL) замените helm_release на ресурс провайдера и оставьте outputs.
variable "namespace"     { type = string }
variable "profile"       { type = string }
variable "storage_class"  {
  type = string
  default = ""
}
variable "storage_size"   {
  type = string
  default = "100Gi"
}
variable "database"      { type = string }
variable "username"      { type = string }
variable "chart_version"  {
  type = string
  default = "11.1.19"
}
resource "random_password" "root"  {
  length = 32
  special = false
}
resource "random_password" "app"   {
  length = 32
  special = false
}
locals {
  architecture   = var.profile == "pilot" ? "standalone" : "replication"
  replica_count  = var.profile == "large" ? 2 : 1
  buffer_pool    = { pilot = "1G", medium = "4G", large = "16G" }[var.profile]
  max_conn       = { pilot = "500", medium = "1500", large = "4000" }[var.profile]
}

resource "helm_release" "mysql" {
  name       = "proctoring-mysql"
  namespace  = var.namespace
  repository = "oci://registry-1.docker.io/bitnamicharts"
  chart      = "mysql"
  version    = var.chart_version
  timeout    = 900

  values = [yamlencode({
    image        = { tag = "8.4.4-debian-12-r0" }
    architecture = local.architecture
    auth = {
      rootPassword = random_password.root.result
      database     = var.database
      username     = var.username
      password     = random_password.app.result
    }
    primary = {
      persistence = { size = var.storage_size, storageClass = var.storage_class }
      resources   = { requests = { cpu = "1", memory = "2Gi" }, limits = { cpu = "4", memory = "8Gi" } }
      # binlog/GTID для PITR (ТЗ §26, §28)
      configuration = <<-CNF
        [mysqld]
        character-set-server=utf8mb4
        collation-server=utf8mb4_0900_ai_ci
        default-time-zone='+00:00'
        log-bin=mysql-bin
        binlog-format=ROW
        binlog-expire-logs-seconds=604800
        gtid-mode=ON
        enforce-gtid-consistency=ON
        sync-binlog=1
        innodb-flush-log-at-trx-commit=1
        innodb-buffer-pool-size=${local.buffer_pool}
        max-connections=${local.max_conn}
        transaction-isolation=READ-COMMITTED
        slow-query-log=1
        long-query-time=1
      CNF
    }
    secondary = {
      replicaCount = local.replica_count
      persistence  = { size = var.storage_size, storageClass = var.storage_class }
    }
    metrics = { enabled = true, serviceMonitor = { enabled = true } }
  })]
}

output "host"          { value = "proctoring-mysql.${var.namespace}.svc.cluster.local" }
output "replica_host"  { value = local.architecture == "replication" ? "proctoring-mysql-secondary.${var.namespace}.svc.cluster.local" : null }
output "database"      { value = var.database }
output "username"      { value = var.username }
output "password"       {
  value = random_password.app.result
  sensitive = true
}
output "root_password"  {
  value = random_password.root.result
  sensitive = true
}