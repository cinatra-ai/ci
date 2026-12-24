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

# <folder>: refuses a folder of the checkout that is reached through a link.
# place_clone deletes and copies, and a link could lead it to a folder of
# someone else, or to the clone itself.
own_folder() {
  [ "$(cd "$1" && pwd -P)" = "$1" ] ||
    fail "${1#"$ROOT"/} is reached through a link. The sites start only from folders that lie in the checkout itself."
}

# <connector> <folder of its clone> <main file of the clone>: finds and checks what
# the site is started from, and sets FILE and PROJECT. It is called for both sites
# before the first write; nothing looks for a path again after that, because a copy
# could change what a path leads to.
#
# The file is the one in the new folder when anything stands there, also a broken
# one or a dangling link, which is refused; else the one in the old folder.
check_site() {
  local connector="$ROOT/extensions/cinatra-ai/$1"
  FILE="$connector/cinatra/dev/services/compose.yml"
  [ -e "$FILE" ] || [ -L "$FILE" ] || FILE="$connector/dev-services/compose.yml"
  [ -e "$FILE" ] || [ -L "$FILE" ] ||
    fail "$1 has neither cinatra/dev/services/compose.yml nor dev-services/compose.yml in extensions/cinatra-ai. Is its pinned commit older than the file?"
  if [ -L "$FILE" ] || [ ! -f "$FILE" ]; then
    fail "The compose file of $1 is not a regular file."
  fi
  PROJECT="$(sed -nE "s/^name:[[:space:]]*[\"']?([a-z0-9][a-z0-9_-]*)[\"']?[[:space:]]*(#.*)?\$/\1/p" "$FILE")"
  [ -n "$PROJECT" ] || fail "The compose file of $1 has no top-level name."
  # Docker would create an empty folder in place of a missing clone.
  [ -f "$ROOT/$2/$3" ] || fail "$2/$3 is missing. It is cloned before the sites start."
  own_folder "$(dirname "$FILE")"
  own_folder "$ROOT/$2"
}

# <folder of the clone> <mounted folder>: copies the clone into the folder beside the
# compose file that the site mounts. The clone stays: the connectors look for it
# there. A link at the mounted folder itself is removed, not followed.
place_clone() {
  rm -rf "${2:?}"
  mkdir "$2"
  cp -a "$ROOT/$1/." "$2"
}

# In the functions below <site> is three arguments: <connector> <compose file> <project>.

# <site> <arguments of docker compose...>
site_compose() {
  (cd "$(dirname "$2")" && docker compose -p "$3" -f "$2" "${@:4}")
}

# <site> <what went wrong>
give_up() {
  site_compose "${@:1:3}" ps -a || true
  site_compose "${@:1:3}" logs --no-color --tail=100 || true
  fail "The site of $1 $4."
}

# <site>
start_site() {
  echo "Starting the site of $1 (compose project $3)"
  site_compose "$@" up -d --wait --wait-timeout "$WAIT_SECONDS" ||
    give_up "$@" "did not start or did not become healthy"
}

check_site wordpress-mcp-connector dev/wordpress-plugin cinatra.php
WORDPRESS=(wordpress-mcp-connector "$FILE" "$PROJECT")
# A connector's file mounts this folder by its written-out path, or by the variable
# at an older pinned commit.
WORDPRESS_DEV_PLUGIN_DIR="$(dirname "$FILE")/wordpress-plugin"
check_site drupal-mcp-connector dev/drupal-module/cinatra cinatra.module
DRUPAL=(drupal-mcp-connector "$FILE" "$PROJECT")
DRUPAL_DEV_MODULE_DIR="$(dirname "$FILE")/drupal-module"
export WORDPRESS_DEV_PLUGIN_DIR DRUPAL_DEV_MODULE_DIR

place_clone dev/wordpress-plugin "$WORDPRESS_DEV_PLUGIN_DIR"
place_clone dev/drupal-module/cinatra "$DRUPAL_DEV_MODULE_DIR"

# The agent runtime has a profile of its own beside the two site profiles.
docker compose --profile wayflow up -d

start_site "${WORDPRESS[@]}"
start_site "${DRUPAL[@]}"

# A site is also healthy without the plugin or module; the suite needs both.
site_compose "${WORDPRESS[@]}" exec -T wordpress wp plugin is-active cinatra --allow-root ||
  give_up "${WORDPRESS[@]}" "runs without the cinatra plugin"
modules="$(site_compose "${DRUPAL[@]}" exec -T drupal \
  drush --root=/drupal/web pm:list --status=enabled --field=name)" || modules=""
grep -qx cinatra <<<"$modules" || give_up "${DRUPAL[@]}" "runs without the cinatra module"

echo "WordPress + Drupal ready (plugin/module active)"
