# Starts the limit gateway hidden on Windows unless it already answers on its port.
# The port must match `listen` in the gateway config. Python: -Python, else pythonw/python on PATH, else the py launcher.
param([int]$Port = 8796, [string]$Python)
$ErrorActionPreference = 'Stop'
$health = "http://127.0.0.1:$Port/gateway/health"
function Test-Gateway { try { return [bool](Invoke-RestMethod $health -TimeoutSec 5).ok } catch { return $false } }

if (Test-Gateway) { "gateway already running on $Port"; return }
$arguments = @('-X', 'utf8', "`"$PSScriptRoot\gateway.py`"")
if (-not $Python) {
    $found = Get-Command pythonw, python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $Python = $found.Source }
    elseif (Get-Command py -CommandType Application -ErrorAction SilentlyContinue) { $Python = 'py'; $arguments = @('-3') + $arguments }
    else { throw 'Python 3 not found; pass -Python <path to pythonw.exe>' }
}
Start-Process -FilePath $Python -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
foreach ($i in 1..30) {
    Start-Sleep -Milliseconds 500
    if (Test-Gateway) { "gateway running on $Port"; return }
}
throw "gateway did not start; see the log set by 'log' in the config (default ~\.claude\limit-gateway\gateway.log)"
