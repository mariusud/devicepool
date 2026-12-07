packer {
  required_plugins {
    tart = {
      source  = "github.com/cirruslabs/tart"
      version = ">= 1.21.0"
    }
  }
}

# Refreshes an existing workspace image: today's main, its dependencies and an incremental build.
# Xcode, the tools and the guest setup stay as workspace.pkr.hcl left them.

variable "base_image" {
  type    = string
  default = "devicepool-bison"
}

variable "vm_name" {
  type    = string
  default = "devicepool-bison-new"
}

variable "silo_mirror" {
  type    = string
  default = "/Users/macci/silo-mirror.git"
}

variable "silo_ref" {
  type    = string
  default = "main"
}

# This checkout, shared so the image's boot script runs its current copy, which stands down in a build.
variable "devicepool_repo" {
  type = string
}

variable "mapbox_token" {
  type      = string
  sensitive = true
}

variable "cpu_count" {
  type    = number
  default = 4
}

variable "memory_gb" {
  type    = number
  default = 6
}

source "tart-cli" "update" {
  vm_base_name = var.base_image
  vm_name      = var.vm_name
  cpu_count    = var.cpu_count
  memory_gb    = var.memory_gb
  ssh_username = "admin"
  ssh_password = "admin"
  ssh_timeout  = "120s"
  headless     = true
  # The "build" share tells the image's boot script not to start a lease in this VM.
  run_extra_args = [
    "--dir=silo:${var.silo_mirror}:ro",
    "--dir=devicepool:${var.devicepool_repo}:ro",
    "--dir=build:${var.devicepool_repo}/vm:ro",
  ]
}

build {
  sources = ["source.tart-cli.update"]

  provisioner "shell" {
    script           = "./provision.sh"
    use_env_var_file = true
    environment_vars = [
      "PROVISION_PHASE=update",
      "SILO_REF=${var.silo_ref}",
      "MAPBOX_TOKEN=${var.mapbox_token}",
    ]
  }
}
