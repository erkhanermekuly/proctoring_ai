# ---------------------------------------------------------------------------
# IaC (ТЗ §26): namespace + data tier (MySQL, Redis, MinIO) + приложение (Helm-чарт infra/helm/proctoring).
# Профили ТЗ §24 переключаются переменной `profile` (pilot | medium | large).
# Cloud/on-prem-агностично: data tier разворачивается операторами/чартами внутри кластера; для managed-сервисов
# (RDS/Cloud SQL, ElastiCache, S3) замените модули на соответствующие ресурсы и передайте endpoints в module.app.
# ---------------------------------------------------------------------------
provider "kubernetes" {
  config_path    = var.kubeconfig_path
  config_context = var.kube_context
}

provider "helm" {
  kubernetes {
    config_path    = var.kubeconfig_path
    config_context = var.kube_context
  }
}

locals {
  profile_values = {
    pilot  = []
    medium = ["${path.module}/../helm/proctoring/values-medium.yaml"]
    large  = ["${path.module}/../helm/proctoring/values-large.yaml"]
  }
  common_labels = {
    "app.kubernetes.io/part-of" = "proctoring"
    "proctoring.io/environment" = var.environment
  }
}

module "namespace" {
  source      = "./modules/k8s-namespace"
  name        = var.namespace
  labels      = local.common_labels
  environment = var.environment
}

module "mysql" {
  source        = "./modules/mysql"
  namespace     = module.namespace.name
  profile       = var.profile
  storage_class = var.storage_class
  storage_size  = var.mysql_storage_size
  database      = "proctoring"
  username      = "proctoring"
  depends_on    = [module.namespace]
}

module "redis" {
  source     = "./modules/redis"
  namespace  = module.namespace.name
  profile    = var.profile
  depends_on = [module.namespace]
}

module "minio" {
  source        = "./modules/minio"
  namespace     = module.namespace.name
  profile       = var.profile
  storage_class = var.storage_class
  storage_size  = var.minio_storage_size
  buckets       = ["evidence", "exports", "temp", "avatars"]
  depends_on    = [module.namespace]
}

# Секрет приложения собирается из выходов модулей (в production — External Secrets/Vault, см. Helm secret-ref.yaml)
resource "random_password" "jwt_secret" {
  length  = 64
  special = false
}

resource "kubernetes_secret_v1" "app" {
  metadata {
    name      = "proctoring-secrets"
    namespace = module.namespace.name
    labels    = local.common_labels
  }
  data = {
    DATABASE_URL           = "mysql+aiomysql://${module.mysql.username}:${module.mysql.password}@${module.mysql.host}:3306/${module.mysql.database}"
    MIGRATION_DATABASE_URL = "mysql+pymysql://root:${module.mysql.root_password}@${module.mysql.host}:3306/${module.mysql.database}"
    MYSQL_ROOT_PASSWORD    = module.mysql.root_password
    JWT_SECRET             = random_password.jwt_secret.result
    MINIO_ACCESS_KEY       = module.minio.access_key
    MINIO_SECRET_KEY       = module.minio.secret_key
    SMTP_USER              = var.smtp_user
    SMTP_PASSWORD          = var.smtp_password
  }
  lifecycle {
    ignore_changes = [data["JWT_SECRET"]]
  } # ротация JWT — отдельной процедурой
}

resource "helm_release" "proctoring" {
  count            = var.deploy_app ? 1 : 0
  name             = "proctoring"
  namespace        = module.namespace.name
  chart            = "${path.module}/../helm/proctoring"
  values           = [for f in local.profile_values[var.profile] : file(f)]
  wait             = true
  timeout          = 900
  atomic           = true
  cleanup_on_fail  = true

  set { name = "global.registry", value = var.image_registry }
  set { name = "global.tag", value = var.image_tag }
  set { name = "global.digest.api", value = var.image_digests["api"] }
  set { name = "global.digest.worker", value = var.image_digests["worker"] }
  set { name = "global.digest.web", value = var.image_digests["web"] }
  set { name = "ingress.host", value = var.domain }
  set { name = "config.corsOrigins", value = "https://${var.domain}" }
  set { name = "config.frontendUrl", value = "https://${var.domain}" }
  set { name = "config.mysqlHost", value = module.mysql.host }
  set { name = "config.redisUrl", value = "redis://${module.redis.host}:6379/0" }
  set { name = "config.celeryBrokerUrl", value = "redis://${module.redis.host}:6379/1" }
  set { name = "config.celeryResultBackend", value = "redis://${module.redis.host}:6379/2" }
  set { name = "config.minioEndpoint", value = module.minio.endpoint }
  set { name = "config.minioPublicEndpoint", value = "https://s3.${var.domain}" }
  set { name = "secrets.existingSecret", value = kubernetes_secret_v1.app.metadata[0].name }

  depends_on = [module.mysql, module.redis, module.minio]
}
