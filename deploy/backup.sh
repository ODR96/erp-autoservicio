#!/usr/bin/env bash
# Backup diario: copia en caliente de la base y, si rclone tiene el remoto "erpetto-nube", la sube.
# Cron (reloj del VPS en Europe/Berlin: 08:30 = 03:30/04:30 en Argentina):
#   30 8 * * * /root/erp-autoservicio/deploy/backup.sh >> /root/backups/backup.log 2>&1
set -u
cd "$(dirname "$0")/.."

DESTINO="${ERP_BACKUP_DIR:-/root/backups/erpetto}"
export ERP_BACKUP_DIR="$DESTINO"

if ! ./venv/bin/python deploy/backup_base.py; then
    exit 1
fi

# La nube recibe copias y nunca borra: si alguien borra el VPS, las de la nube siguen.
if command -v rclone >/dev/null 2>&1 && rclone listremotes | grep -q '^erpetto-nube:$'; then
    rclone copy "$DESTINO" erpetto-nube:erpetto-backups --include 'erpetto-*.db.gz' --max-age 3d \
        && echo "$(date '+%Y-%m-%d %H:%M') OK nube" \
        || echo "$(date '+%Y-%m-%d %H:%M') ERROR nube"
fi
