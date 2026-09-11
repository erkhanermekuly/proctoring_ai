variable "name"        { type = string }
variable "labels"      { type = map(string), default = {} }
variable "environment" { type = string }

resource "kubernetes_namespace_v1" "this" {
  metadata {
    name   = var.name
    labels = merge(var.labels, { "proctoring.io/data-tier" = "true", "pod-security.kubernetes.io/enforce" = "restricted", "pod-security.kubernetes.io/enforce-version" = "latest" })
  }
}

# Квоты профиля: защищают кластер от неконтролируемого роста (ТЗ §29)
resource "kubernetes_resource_quota_v1" "this" {
  metadata {
    name = "proctoring-quota"
    namespace = kubernetes_namespace_v1.this.metadata[0].name
  }
  spec {
    hard = {
      "requests.cpu"    = var.environment == "production" ? "64" : "16"
      "requests.memory" = var.environment == "production" ? "128Gi" : "32Gi"
      "pods"            = "200"
    }
  }
}

resource "kubernetes_limit_range_v1" "this" {
  metadata {
    name = "proctoring-limits"
    namespace = kubernetes_namespace_v1.this.metadata[0].name
  }
  spec {
    limit {
      type            = "Container"
      default         = { cpu = "500m", memory = "512Mi" }
      default_request = { cpu = "100m", memory = "128Mi" }
    }
  }
}

output "name" { value = kubernetes_namespace_v1.this.metadata[0].name }
