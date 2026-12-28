#!/usr/bin/env bash
set -euo pipefail

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --skills ) ]]; then
    echo "Usage: bash scripts/install.sh [--skills]" >&2
    exit 2
fi
skills="${1:-}"
CDPATH='' cd "$(dirname "$0")/.."
root="$(pwd -P)"
skill="$root/skills/playtest"
launcher="$root/src/cli.ts"
bin="${HOME:?}/.local/bin/playtest"
codex="$HOME/.agents/skills/playtest"
claude="$HOME/.claude/skills/playtest"

if [[ ! -x "$launcher" || ! -f package.json || ! -f pnpm-lock.yaml ||
      ( -n "$skills" && ! -f "$skill/SKILL.md" ) ]]; then
    echo "Incomplete Playtest checkout at $root" >&2
    exit 1
fi
if [[ -L node_modules ]]; then
    echo "Refusing to install dependencies with a symlink at $root/node_modules" >&2
    exit 1
fi

# Check every destination before installing dependencies or creating links.
link() {
    local source="$1" target="$2"
    if [[ -L "$target" && "$target" -ef "$source" ]]; then
        return
    fi
    if [[ "$target" == "$bin" && -L "$target" && "$(readlink "$target")" == "$skill/scripts/playtest" ]]; then
        if [[ "$3" == install ]]; then
            ln -sfn "$source" "$target"
        fi
        return
    fi
    if [[ -e "$target" || -L "$target" ]]; then
        echo "Conflict: $target already exists. Move it aside and rerun setup." >&2
        exit 1
    fi
    if [[ "$3" == install ]]; then
        mkdir -p "$(dirname "$target")"
        ln -s "$source" "$target"
    fi
}

links() {
    link "$launcher" "$bin" "$1"
    if [[ -n "$skills" ]]; then
        link "$skill" "$codex" "$1"
        link "$skill" "$claude" "$1"
    fi
}

links check
pnpm install --frozen-lockfile
links install
echo "Installed $bin from $root"
if [[ -n "$skills" ]]; then
    echo "Linked the Playtest skill for Codex and Claude"
fi
