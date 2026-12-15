# Programa la copia de seguridad todos los días a las 21:00.
# Si la PC estaba apagada a esa hora, se hace apenas se prende.
# Para quitarla: Unregister-ScheduledTask -TaskName "Respaldo Paga Raton"
$ErrorActionPreference = "Stop"
$proyecto = Split-Path $PSScriptRoot -Parent
$node = (Get-Command node).Source
$orden = "/c `"`"$node`" respaldo\respaldo.js crear >> respaldos\respaldo.log 2>&1`""

# Primero una copia de verdad: si falla, no se programa nada.
Push-Location $proyecto
try { & $node "respaldo\respaldo.js" crear } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { Write-Host "No se programó: primero hay que resolver el error de arriba."; exit 1 }
New-Item -ItemType Directory -Force (Join-Path $proyecto "respaldos") | Out-Null

$accion = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $orden -WorkingDirectory $proyecto
$cuando = New-ScheduledTaskTrigger -Daily -At "21:00"
$opciones = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "Respaldo Paga Raton" -Action $accion -Trigger $cuando -Settings $opciones -Force | Out-Null
Write-Host "Listo: copia automática todos los días a las 21:00."
