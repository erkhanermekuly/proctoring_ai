# MinIO (ТЗ §21): pilot — standalone; medium/large — distributed (4+ узла, erasure coding). Bucket'ы приватные,
# versioning + lifecycle. Не публикуется наружу; presigned URL через отдельный ingress s3.<domain> с TLS.
variable "namespace"     { type = string }
variable "profile"       { type = string }
variable "storage_class"  {
  type = string
  default = ""
}
variable "storage_size"   {
  type = string
  default = "500Gi"
}
variable "buckets"       { type = list(string) }
variable "chart_version"  {
  type = string
  default = "14.7.0"
}
resource "random_password" "access"  {
  length = 20
  special = false
}
resource "random_password" "secret"  {
  length = 40
  special = false
}
locals {
  mode     = var.profile == "pilot" ? "standalone" : "distributed"
  replicas = var.profile == "large" ? 8 : 4
}

resource "helm_release" "minio" {
  name       = "proctoring-minio"
  namespace  = var.namespace
  repository = "oci://registry-1.docker.io/bitnamicharts"
  chart      = "minio"
  version    = var.chart_version

  values = [yamlencode({
    image = { tag = "2025.4.22-debian-12-r0" }
    mode  = local.mode
    auth  = { rootUser = random_password.access.result, rootPassword = random_password.secret.result }
    statefulset = { replicaCount = local.replicas }
    persistence = { size = var.storage_size, storageClass = var.storage_class }
    defaultBuckets = join(",", var.buckets)
    provisioning = {
      enabled = true
      config  = [{ name = "region", options = { name = "us-east-1" } }]
      buckets = [for b in var.buckets : {
        name       = b
        versioning = contains(["evidence", "exports"], b) ? "Versioned" : "Suspended"
        lifecycle  = b == "temp" ? [{ id = "expire-temp", expiry = { days = 1 } }] : b == "exports" ? [{ id = "expire-exports", expiry = { days = 30 } }] : []
      }]
    }
    metrics = { serviceMonitor = { enabled = true }, prometheusAuthType = "public" }
  })]
}

output "endpoint"   { value = "http://proctoring-minio.${var.namespace}.svc.cluster.local:9000" }
output "access_key"  {
  value = random_password.access.result
  sensitive = true
}
output "secret_key"  {
  value = random_password.secret.result
  sensitive = true
}