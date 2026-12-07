packer {
  required_plugins {
    tart = {
      source  = "github.com/cirruslabs/tart"
      version = ">= 1.21.0"
    }
  }
}

# An OCI image or the name of a local Tart VM.
variable "base_image" {
  type    = string
  default = "ghcr.io/cirruslabs/macos-tahoe-vanilla:latest"
}

# build.sh builds into devicepool-bison-new and renames it.
variable "vm_name" {
  type    = string
  default = "devicepool-bison"
}

variable "xcode_path" {
  type    = string
  default = "/Applications/Xcode.app"
}

# A bare silo mirror on the host that a job keeps fetched, main and refs/pull/*/head included.
variable "silo_mirror" {
  type    = string
  default = "/Users/macci/silo-mirror.git"
}

variable "silo_ref" {
  type    = string
  default = "main"
}

# Mapbox DOWNLOADS:READ token; pod install fetches the Mapbox SDK with it.
variable "mapbox_token" {
  type      = string
  sensitive = true
}

# A git URL, or an absolute path on the host that is copied in as it is on disk.
variable "devicepool_repo" {
  type    = string
  default = "https://github.com/mariusud/hangar.git"
}

variable "broker_url" {
  type = string
}

# A host token from `devicepool join-token`.
variable "agent_token" {
  type      = string
  sensitive = true
}

variable "simulator_device" {
  type    = string
  default = "iPhone 17"
}

variable "cpu_count" {
  type    = number
  default = 4
}

variable "memory_gb" {
  type    = number
  default = 8
}

variable "disk_size_gb" {
  type    = number
  default = 120
}

source "tart-cli" "workspace" {
  vm_base_name = var.base_image
  vm_name      = var.vm_name

  cpu_count    = var.cpu_count
  memory_gb    = var.memory_gb
  disk_size_gb = var.disk_size_gb

  ssh_username = "admin"
  ssh_password = "admin"
  ssh_timeout  = "120s"
  headless     = true

  # VirtioFS cannot copy Xcode's symlink tree directly, so it goes over as a tar.
  run_extra_args = ["--dir=hosttmp:/private/tmp:ro", "--dir=silo:${var.silo_mirror}:ro"]
}

build {
  sources = ["source.tart-cli.workspace"]

  provisioner "shell-local" {
    inline = [
      "tar -cf /private/tmp/devicepool-xcode.tar -C '${dirname(var.xcode_path)}' '${basename(var.xcode_path)}'",
      "rm -f /private/tmp/devicepool-src.tar",
      "case '${var.devicepool_repo}' in /*) tar -cf /private/tmp/devicepool-src.tar --exclude node_modules -C '${var.devicepool_repo}' . ;; esac",
    ]
  }

  provisioner "shell" {
    script = "./provision.sh"
    environment_vars = [
      "PROVISION_PHASE=xcode",
      "XCODE_APP=${basename(var.xcode_path)}",
    ]
  }

  provisioner "shell-local" {
    inline = ["rm -f /private/tmp/devicepool-xcode.tar"]
  }

  provisioner "shell" {
    script           = "./provision.sh"
    environment_vars = ["PROVISION_PHASE=tools"]
  }

  provisioner "shell" {
    script           = "./provision.sh"
    use_env_var_file = true
    environment_vars = [
      "PROVISION_PHASE=app",
      "SILO_REF=${var.silo_ref}",
      "MAPBOX_TOKEN=${var.mapbox_token}",
      "SIMULATOR_DEVICE=${var.simulator_device}",
    ]
  }

  provisioner "file" {
    source      = "./boot.sh"
    destination = "/tmp/devicepool-boot.sh"
  }

  provisioner "shell" {
    script           = "./provision.sh"
    use_env_var_file = true
    environment_vars = [
      "PROVISION_PHASE=configure",
      "DEVICEPOOL_REPO=${var.devicepool_repo}",
      "BROKER_URL=${var.broker_url}",
      "AGENT_TOKEN=${var.agent_token}",
    ]
  }

  provisioner "shell-local" {
    inline = ["rm -f /private/tmp/devicepool-src.tar"]
  }

  # The tart plugin shuts the guest down gracefully after the last provisioner.
}
