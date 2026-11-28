#!/bin/sh
set -eu
mkdir -p /data
chown app:app /data
exec runuser -u app -- /usr/local/bin/authenticator
