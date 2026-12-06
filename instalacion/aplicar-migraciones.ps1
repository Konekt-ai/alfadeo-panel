<#
.SYNOPSIS
  Aplica a la base los cambios de la carpeta migraciones\ que falten.

.DESCRIPTION
  Cada archivo .sql de migraciones\ es un cambio a la base (una columna
  nueva, un indice). Se aplican en orden de nombre, una sola vez: la tabla
  migraciones_aplicadas guarda cuales ya corrieron.

  Cada archivo va en UNA transaccion junto con su registro: si truena a la
  mitad no queda nada aplicado ni anotado, y la siguiente vez se reintenta.

  Lo corre "actualizar" antes de compilar. No hace falta correrlo a mano.

.PARAMETER Revisar
  Solo dice cuantas faltan, sin aplicar nada. Lo usa "estado".
#>
param(
  [string]$Raiz = "C:\alfadeo",
  [switch]$Revisar
)

$ErrorActionPreference = "Stop"
. "$PSScriptRoot\comun.ps1"

$cfg  = Get-Config -Raiz $Raiz
$PSQL = Join-Path $Raiz "pgsql\bin\psql.exe"
$dir  = Join-Path $cfg.Panel "migraciones"

if (-not (Test-Path $PSQL)) { throw "No hay PostgreSQL en $Raiz\pgsql." }

$envLocal = Join-Path $cfg.Panel ".env.local"
$url = $null
foreach ($l in (Get-Content $envLocal -ErrorAction SilentlyContinue)) {
  if ($l -match '^\s*DATABASE_URL\s*=\s*(.+?)\s*$') { $url = $Matches[1].Trim('"').Trim("'") }
}
if (-not $url) { throw "Falta DATABASE_URL en $envLocal" }

$archivos = @(Get-ChildItem $dir -Filter "*.sql" -ErrorAction SilentlyContinue | Sort-Object Name)
if ($archivos.Count -eq 0) {
  if ($Revisar) { Write-Output "  migraciones  ninguna en el repo" } else { Write-Output "migraciones: ninguna" }
  exit 0
}

# La tabla de control. Si no existe, ninguna se ha aplicado.
if (-not $Revisar) {
  $r = Nativo $PSQL @($url, "-v", "ON_ERROR_STOP=1", "-q", "-c",
    "create table if not exists migraciones_aplicadas (nombre text primary key, aplicada_en timestamptz not null default now())") -Silencioso
  if ($r.codigo -ne 0) { throw ("No se pudo crear migraciones_aplicadas: " + $r.salida) }
}

$r = Nativo $PSQL @($url, "-t", "-A", "-c",
  "select nombre from migraciones_aplicadas") -Silencioso
$aplicadas = @{}
if ($r.codigo -eq 0) {
  foreach ($l in ($r.salida -split "`n")) { $t = $l.Trim(); if ($t) { $aplicadas[$t] = $true } }
}

$pendientes = @($archivos | Where-Object { -not $aplicadas.ContainsKey($_.Name) })

if ($Revisar) {
  if ($pendientes.Count -eq 0) {
    Write-Output ("  migraciones  " + $archivos.Count + " aplicadas, ninguna pendiente")
  } else {
    Write-Output ("  migraciones  FALTAN " + $pendientes.Count + " - corre: actualizar")
    foreach ($p in $pendientes) { Write-Output ("                " + $p.Name) }
  }
  exit 0
}

if ($pendientes.Count -eq 0) {
  Write-Output "migraciones: al dia"
  exit 0
}

foreach ($p in $pendientes) {
  Write-Output ("migracion: " + $p.Name + " ...")
  # El nombre lo ponemos nosotros, pero por si acaso no se cuela una comilla.
  $nombre = $p.Name.Replace("'", "''")
  # -1 con -f y -c juntos: el archivo y su registro en la MISMA transaccion.
  $r = Nativo $PSQL @($url, "-v", "ON_ERROR_STOP=1", "-1", "-q",
    "-f", $p.FullName,
    "-c", "insert into migraciones_aplicadas (nombre) values ('$nombre')") -Silencioso
  foreach ($l in ($r.salida -split "`n")) {
    $t = $l.Trim()
    if ($t) { Write-Output ("    " + ($t -replace '^.*NOTICE:\s*', 'aviso: ')) }
  }
  if ($r.codigo -ne 0) {
    Write-Output ("FALLO " + $p.Name + ". La base quedo sin ese cambio.")
    exit 1
  }
}
Write-Output ("migraciones: " + $pendientes.Count + " aplicada(s)")
exit 0
