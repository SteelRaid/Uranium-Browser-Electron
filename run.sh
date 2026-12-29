#!/bin/sh
# Goose Browser (Chrome-like, Electron/Chromium engine)
cd "$(dirname "$0")"
exec ./node_modules/.bin/electron . "$@"
