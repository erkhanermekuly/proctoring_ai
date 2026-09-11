# Redis 7 через bitnami/redis: pilot — standalone AOF; medium/large — replication + Sentinel (Redis HA, ТЗ §24).
variable "namespace"     { type = string }
variable "profile"       { type = string }
variable "chart_version"  {
  type = string
  default = "20.1.0"
}
locals {
  architecture = var.profile == "pilot" ? "standalone" : "replication"
  maxmemory    = { pilot = "512mb", medium = "2gb", large = "8gb" }[var.profile]
}

resource "helm_release" "redis" {
  name       = "proctoring-redis"
  namespace  = var.namespace
  repository = "oci://registry-1.docker.io/bitnamicharts"
  chart      = "redis"
  version    = var.chart_version

  values = [yamlencode({
    image        = { tag = "7.4.1-debian-12-r0" }
    architecture = local.architecture
    auth         = { enabled = false }   # доступ ограничен NetworkPolicy; при необходимости включите пароль и REDIS_URL с auth
    commonConfiguration = "appendonly yes\nappendfsync everysec\nmaxmemory ${local.maxmemory}\nmaxmemory-policy volatile-lru\n"
    master   = { persistence = { size = "10Gi" } }
    replica  = { replicaCount = var.profile == "large" ? 3 : 2, persistence = { size = "10Gi" } }
    sentinel = { enabled = local.architecture == "replication" }
    metrics  = { enabled = true, serviceMonitor = { enabled = true } }
  })]
}

output "host" {
  value = "proctoring-redis-master.${var.namespace}.svc.cluster.local"
}
