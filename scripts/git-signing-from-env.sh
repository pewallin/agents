#!/usr/bin/env bash
# SessionStart hook (.claude/settings.json): when the session's environment holds a git
# signing key, git signs every commit and tag with it. Cloud sessions get the key as the
# environment variable AGENTS_GIT_SIGNING_KEY (the private SSH key, base64), because a cloud
# environment's setup script cannot read its variables. Without the variable it does nothing,
# so local sessions keep their own git configuration.
set -euo pipefail
[ -n "${AGENTS_GIT_SIGNING_KEY:-}" ] || exit 0
# Git signs through ssh-keygen, which a fresh cloud container may lack.
if ! command -v ssh-keygen >/dev/null; then
  sudo=""; [ "$(id -u)" = 0 ] || sudo="sudo -n"
  $sudo apt-get install -y -q openssh-client >/dev/null 2>&1 \
    || { $sudo apt-get update -q >/dev/null 2>&1 && $sudo apt-get install -y -q openssh-client >/dev/null 2>&1; }
fi
key="$HOME/.ssh/agents_git_signing"
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
umask 077
printf '%s' "$AGENTS_GIT_SIGNING_KEY" | tr -d ' \n\r' | base64 -d > "$key"
ssh-keygen -y -f "$key" > "$key.pub"
git config --global gpg.format ssh
git config --global user.signingkey "$key.pub"
git config --global commit.gpgsign true
git config --global tag.gpgsign true
