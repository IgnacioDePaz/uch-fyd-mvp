#!/bin/sh
set -eu

: "${AUTH_SERVICE_URL:?AUTH_SERVICE_URL is required}"
: "${CORE_SERVICE_URL:?CORE_SERVICE_URL is required}"

escape_sed_replacement() {
    printf '%s' "$1" | sed 's/[\\&|]/\\&/g'
}

AUTH_SERVICE_URL_ESCAPED=$(escape_sed_replacement "$AUTH_SERVICE_URL")
CORE_SERVICE_URL_ESCAPED=$(escape_sed_replacement "$CORE_SERVICE_URL")

sed \
    -e "s|__AUTH_SERVICE_URL__|${AUTH_SERVICE_URL_ESCAPED}|g" \
    -e "s|__CORE_SERVICE_URL__|${CORE_SERVICE_URL_ESCAPED}|g" \
    /tmp/nginx.template.conf > /etc/nginx/conf.d/default.conf
