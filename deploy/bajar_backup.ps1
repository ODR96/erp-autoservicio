# Baja a esta PC las copias del VPS y el .env. La PC pide; el VPS no tiene acceso a la PC.
# Tarea programada de Windows, todos los días a las 09:00:
#   powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Users\Asus\Desktop\ERP_AUTOSERVICIO\deploy\bajar_backup.ps1"
param(
    [string]$Servidor = "root@185.249.225.63",
    [string]$Carpeta = "$env:USERPROFILE\Backups\ERPetto"
)

$copias = Join-Path $Carpeta "base"
$secretos = Join-Path $Carpeta "env"
New-Item -ItemType Directory -Force -Path $copias, $secretos | Out-Null
$log = Join-Path $Carpeta "bajadas.log"

function Bajar($origen, $destino) {
    # El SSH a veces corta en el saludo: hasta 3 intentos.
    for ($i = 1; $i -le 3; $i++) {
        scp -q -o ConnectTimeout=20 -o BatchMode=yes $origen $destino
        if ($LASTEXITCODE -eq 0) { return $true }
        Start-Sleep -Seconds 20
    }
    return $false
}

$hora = Get-Date -Format "yyyy-MM-dd HH:mm"
$okBase = Bajar "${Servidor}:/root/backups/erpetto/erpetto-*.db.gz" $copias
$sello = Get-Date -Format "yyyy-MM-dd"
$okEnv = Bajar "${Servidor}:/root/erp-autoservicio/.env" (Join-Path $secretos "env-$sello")

# En la PC se guardan 60 días de copias y 30 del .env.
Get-ChildItem $copias -Filter "erpetto-*.db.gz" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-60) } | Remove-Item
Get-ChildItem $secretos -Filter "env-*" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item

$ultima = Get-ChildItem $copias -Filter "erpetto-*.db.gz" | Sort-Object Name -Descending | Select-Object -First 1
Add-Content $log "$hora base=$okBase env=$okEnv ultima=$($ultima.Name)"
if (-not $okBase) { exit 1 }
