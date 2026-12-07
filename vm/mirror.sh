#!/usr/bin/env bash
# Keeps a bare mirror of the app repo fresh for workspace VMs, which read it through a read-only
# share and never hold a GitHub token. install-mirror.sh runs it every minute on the host.
# Usage: mirror.sh [MIRROR_DIR] [REMOTE] [SSH_KEY]
set -euo pipefail

mirror=${1:-$HOME/silo-mirror.git}
remote=${2:-git@github.com:monilas/silo.git}
key=${3:-$HOME/.ssh/silo-mirror}

[[ -d $mirror ]] || git init -q --bare "$mirror"
export GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
git -C "$mirror" fetch -q --prune "$remote" \
	'+refs/heads/main:refs/heads/main' '+refs/pull/*/head:refs/pull/*/head' '+refs/pull/*/merge:refs/pull/*/merge'
