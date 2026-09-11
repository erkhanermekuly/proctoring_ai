terraform {
  required_version = ">= 1.6.0"
  required_providers {
    kubernetes = { source = "hashicorp/kubernetes", version = "~> 2.30" }
    helm       = { source = "hashicorp/helm", version = "~> 2.14" }
    random     = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # Remote state (production): S3/MinIO backend с блокировкой; для пилота — local
  # backend "s3" {
  #   bucket = "proctoring-tfstate"; key = "production/terraform.tfstate"; region = "us-east-1"
  #   endpoint = "https://minio.infra.example.edu"; skip_credentials_validation = true; force_path_style = true
  # }
}
