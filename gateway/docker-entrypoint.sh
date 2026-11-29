#!/bin/sh
set -eu

: "${AUTH_SERVICE_URL:?AUTH_SERVICE_URL is required}"
: "${CORE_SERVICE_URL:?CORE_SERVICE_URL is required}"

sed \
    -e "s|__AUTH_SERVICE_URL__|${AUTH_SERVICE_URL}|g" \
    -e "s|__CORE_SERVICE_URL__|${CORE_SERVICE_URL}|g" \
    /tmp/nginx.template.conf > /etc/nginx/conf.d/default.conf
