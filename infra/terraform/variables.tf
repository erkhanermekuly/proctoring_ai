variable "kubeconfig_path"  {
  type = string
  default = "~/.kube/config"
}
variable "kube_context"     {
  type = string
  default = null
}
variable "environment" {
  type        = string
  description = "dev | staging | production"
  validation {
    condition     = contains(["dev", "staging", "production"], var.environment)
    error_message = "environment: dev | staging | production"
  }
}
variable "profile" {
  type        = string
  default     = "pilot"
  description = "Профиль нагрузки ТЗ §24: pilot | medium | large"
  validation {
    condition     = contains(["pilot", "medium", "large"], var.profile)
    error_message = "profile: pilot | medium | large"
  }
}
variable "namespace"       {
  type = string
  default = "proctoring"
}
variable "domain"          {
  type = string
  description = "Публичный домен, напр. exam.example.edu"
}
variable "storage_class"   {
  type = string
  default = ""
}
variable "mysql_storage_size"  {
  type = string
  default = "100Gi"
}
variable "minio_storage_size"  {
  type = string
  default = "500Gi"
}
variable "image_registry"  {
  type = string
  default = "ghcr.io/example/proctoring"
}
variable "image_tag" {
  type = string
  validation {
    condition     = var.image_tag != "latest"
    error_message = "latest запрещён в production (ТЗ §26)"
  }
}
variable "image_digests" {
  type        = map(string)
  default     = { api = "", worker = "", web = "" }
  description = "sha256-дайджесты образов из CI (SBOM/подпись) — предпочтительнее тега"
}
variable "deploy_app"     {
  type = bool
  default = true
}
variable "smtp_user"      {
  type = string
  default = ""
  sensitive = true
}
variable "smtp_password"  {
  type = string
  default = ""
  sensitive = true
}