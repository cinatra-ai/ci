#!/usr/bin/env bash
set -euo pipefail

# Starts core's own services and the two test sites, each site from the compose
# file of its connector:
# extensions/cinatra-ai/<connector>/cinatra/dev/services/compose.yml, or
# dev-services/compose.yml there when the pinned commit is older than the move.
# Run it in the root folder of a cinatra checkout, after the connectors, the
# WordPress plugin and the Drupal module are cloned.
#
# Every site is a compose project of its own, with the name the file gives
# itself. `-p` passes that name, because a COMPOSE_PROJECT_NAME of the caller
# would win over it. The call runs in the file's folder, so Compose does not read
# an `.env` of the checkout.
#
# The logs printed here are those of a site that did not start. No credential of
# the application is in them: the application connects to the sites later.

ROOT="$(pwd -P)"
WAIT_SECONDS=600

fail() {
  echo "::error::$*"
  exit 1
}

# <connector>: the file in the new folder when anything stands there, also a broken
# one or a dangling link, so check_site refuses it; else the one in the old folder.
compose_file() {
  local connector="$ROOT/extensions/cinatra-ai/$1"
  local file="$connector/cinatra/dev/services/compose.yml"
  if [ -e "$file" ] || [ -L "$file" ]; then
    echo "$file"
  else
    echo "$connector/dev-services/compose.yml"
  fi
}

project_name() {
  sed -nE "s/^name:[[:space:]]*[\"']?([a-z0-9][a-z0-9_-]*)[\"']?[[:space:]]*(#.*)?\$/\1/p" "$(compose_file "$1")"
}

# <connector> <arguments of docker compose...>
site_compose() {
  local file project
  file="$(compose_file "$1")"
  project="$(project_name "$1")"
  shift
  (cd "$(dirname "$file")" && docker compose -p "$project" -f "$file" "$@")
}

# <folder>: refuses a folder of the checkout that is reached through a link.
# place_clone deletes and copies, and a link could lead it to a folder of
# someone else, or to the clone itself.
own_folder() {
  [ "$(cd "$1" && pwd -P)" = "$1" ] ||
    fail "${1#"$ROOT"/} is reached through a link. The sites start only from folders that lie in the checkout itself."
}

# <connector> <main file of the clone that the site mounts>
check_site() {
  local file
  file="$(compose_file "$1")"
  [ -e "$file" ] || [ -L "$file" ] ||
    fail "$1 has neither cinatra/dev/services/compose.yml nor dev-services/compose.yml in extensions/cinatra-ai. Is its pinned commit older than the file?"
  [ -f "$file" ] || fail "The compose file of $1 is not a regular file."
  [ -n "$(project_name "$1")" ] || fail "The compose file of $1 has no top-level name."
  # Docker would create an empty folder in place of a missing clone.
  [ -f "$ROOT/$2" ] || fail "$2 is missing. It is cloned before the sites start."
  own_folder "$(dirname "$file")"
  own_folder "$(dirname "$ROOT/$2")"
}

# <connector> <clone> <folder>: copies the clone into the folder beside the compose
# file that the site mounts. The clone stays: the connectors look for it there.
# check_site has refused both folders if a link leads to them; a link at the
# mounted folder itself is removed, not followed.
place_clone() {
  PLACED="$(dirname "$(compose_file "$1")")/${3:?}"
  rm -rf "$PLACED"
  mkdir "$PLACED"
  cp -a "$ROOT/$2/." "$PLACED"
}

# <connector> <what went wrong>
give_up() {
  site_compose "$1" ps -a || true
  site_compose "$1" logs --no-color --tail=100 || true
  fail "The site of $1 $2."
}

# <connector>
start_site() {
  echo "Starting the site of $1 (compose project $(project_name "$1"))"
  site_compose "$1" up -d --wait --wait-timeout "$WAIT_SECONDS" ||
    give_up "$1" "did not start or did not become healthy"
}

check_site wordpress-mcp-connector dev/wordpress-plugin/cinatra.php
check_site drupal-mcp-connector dev/drupal-module/cinatra/cinatra.module

# A connector's file mounts this folder by its written-out path, or by the variable
# at an older pinned commit.
place_clone wordpress-mcp-connector dev/wordpress-plugin wordpress-plugin
export WORDPRESS_DEV_PLUGIN_DIR="$PLACED"
place_clone drupal-mcp-connector dev/drupal-module/cinatra drupal-module
export DRUPAL_DEV_MODULE_DIR="$PLACED"

# The agent runtime has a profile of its own beside the two site profiles.
docker compose --profile wayflow up -d

start_site wordpress-mcp-connector
start_site drupal-mcp-connector

# A site is also healthy without the plugin or module; the suite needs both.
site_compose wordpress-mcp-connector exec -T wordpress wp plugin is-active cinatra --allow-root ||
  give_up wordpress-mcp-connector "runs without the cinatra plugin"
modules="$(site_compose drupal-mcp-connector exec -T drupal \
  drush --root=/drupal/web pm:list --status=enabled --field=name)" || modules=""
grep -qx cinatra <<<"$modules" || give_up drupal-mcp-connector "runs without the cinatra module"

echo "WordPress + Drupal ready (plugin/module active)"
