"""Copia diaria de la base. Corre en el VPS por cron (ver deploy/backup.sh).

Usa la copia en caliente de SQLite: se puede correr con el sistema vendiendo.
Un cp del archivo puede copiarlo a medio escribir.

Guarda erpetto-AAAA-MM-DD_HHMM.db.gz en ERP_BACKUP_DIR (por defecto /root/backups/erpetto).
Conserva las últimas 14 y la más nueva de cada uno de los últimos 6 meses.
Sale con código 1 si la copia no pasa el control de integridad: esa copia no se guarda.
"""
import gzip
import os
import re
import shutil
import sqlite3
import sys
from datetime import datetime

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, RAIZ)
from backend.database import RUTA_DB  # noqa: E402

DESTINO = os.environ.get("ERP_BACKUP_DIR", "/root/backups/erpetto")
DIARIAS = 14
MENSUALES = 6
PATRON = re.compile(r"^erpetto-(\d{4})-(\d{2})-(\d{2})_(\d{4})\.db\.gz$")


def copiar() -> str:
    os.makedirs(DESTINO, exist_ok=True)
    sello = datetime.now().strftime("%Y-%m-%d_%H%M")
    temporal = os.path.join(DESTINO, f".tmp-{sello}.db")
    final = os.path.join(DESTINO, f"erpetto-{sello}.db.gz")

    origen = sqlite3.connect(f"file:{RUTA_DB}?mode=ro", uri=True)
    copia = sqlite3.connect(temporal)
    try:
        origen.backup(copia)
        estado = copia.execute("PRAGMA integrity_check").fetchone()[0]
    finally:
        copia.close()
        origen.close()

    if estado != "ok":
        os.remove(temporal)
        raise RuntimeError(f"La copia no pasó el control de integridad: {estado}")

    with open(temporal, "rb") as entrada, gzip.open(final, "wb", compresslevel=9) as salida:
        shutil.copyfileobj(entrada, salida)
    os.remove(temporal)
    os.chmod(final, 0o600)
    return final


def rotar():
    archivos = sorted(
        (n for n in os.listdir(DESTINO) if PATRON.match(n)),
        reverse=True,
    )
    conservar = set(archivos[:DIARIAS])
    meses = []
    for nombre in archivos:
        mes = nombre[8:15]
        if mes not in meses:
            meses.append(mes)
            if len(meses) <= MENSUALES:
                conservar.add(nombre)
    for nombre in archivos:
        if nombre not in conservar:
            os.remove(os.path.join(DESTINO, nombre))


if __name__ == "__main__":
    try:
        archivo = copiar()
    except Exception as e:
        print(f"{datetime.now():%Y-%m-%d %H:%M} ERROR backup: {e}", file=sys.stderr)
        sys.exit(1)
    rotar()
    print(f"{datetime.now():%Y-%m-%d %H:%M} OK {archivo} ({os.path.getsize(archivo)} bytes)")
