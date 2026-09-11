output "namespace"      { value = module.namespace.name }
output "mysql_host"     { value = module.mysql.host }
output "redis_host"     { value = module.redis.host }
output "minio_endpoint" { value = module.minio.endpoint }
output "app_url"        { value = "https://${var.domain}" }
output "secret_name"    { value = kubernetes_secret_v1.app.metadata[0].name }
