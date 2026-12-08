# Starts the limit gateway hidden unless it already answers on its port.
param([int]$Port = 8796)
$ErrorActionPreference = 'Stop'
$health = "http://127.0.0.1:$Port/gateway/health"
function Test-Gateway { try { return [bool](Invoke-RestMethod $health -TimeoutSec 5).ok } catch { return $false } }

if (Test-Gateway) { "gateway already running on $Port"; return }
$python = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\pythonw.exe'
Start-Process -FilePath $python -ArgumentList '-X', 'utf8', "`"$PSScriptRoot\gateway.py`"" -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
foreach ($i in 1..30) {
    Start-Sleep -Milliseconds 500
    if (Test-Gateway) { "gateway running on $Port"; return }
}
throw "gateway did not start; see $env:USERPROFILE\.claude\limit-gateway\gateway.log"
