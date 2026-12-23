#!/usr/bin/env bash
# N2 Wheels stock pickup: moves settled supplier CSVs from the SFTP stock/
# drop into a root-only staging dir, then runs the stock-sync tool.
# Dry-run by default: sync-stock.mjs only writes to Supabase when APPLY=1.
set -u
ENVF=/etc/n2wheels-stock-sync.env
[ -r "$ENVF" ] && { set -a; . "$ENVF"; set +a; }
SRC=/srv/sftp/tyroom/stock
IN=/var/lib/n2wheels-stock-sync/incoming
LOG=/var/log/n2wheels-stock-sync.log
mkdir -p "$IN"
shopt -s nullglob
for f in "$SRC"/*.csv "$SRC"/*.CSV; do
  # only take files that have been quiet for >2 minutes (avoid mid-upload grabs)
  if [ -z "$(find "$f" -mmin -2 2>/dev/null)" ]; then
    mv "$f" "$IN/"
  fi
done
if compgen -G "$IN/*.csv" > /dev/null; then
  /usr/bin/node /opt/n2wheels/stock-sync/sync-stock.mjs "$IN" >> "$LOG" 2>&1
fi
