<#
  Starts, stops and checks the whole platform on this machine (Windows PowerShell 5.1 or 7).

    deploy\platform.ps1 start            # database, Redis, API, admin API, live feed, proxy, camera
    deploy\platform.ps1 start -Funnel    # also publish the API, live feed and camera with Tailscale Funnel
    deploy\platform.ps1 start -Admin     # also the website on http://localhost:3000 (for the admin console)
    deploy\platform.ps1 status
    deploy\platform.ps1 stop

  Settings come from deploy\platform.env (copy platform.env.example). Logs go to .run\platform\logs.
#>
param(
  [ValidateSet('start', 'stop', 'status', 'restart')][string]$Command = 'status',
  [switch]$Funnel,
  [switch]$Admin,
  [string]$EnvFile = ''
)
$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$State = Join-Path $Repo '.run\platform'
$Logs = Join-Path $State 'logs'
$PidFile = Join-Path $State 'pids.txt'
if (-not $EnvFile) { $EnvFile = Join-Path $PSScriptRoot 'platform.env' }

function Import-PlatformEnv {
  if (-not (Test-Path $EnvFile)) {
    throw "No settings yet: copy deploy\platform.env.example to deploy\platform.env and fill it in."
  }
  foreach ($line in Get-Content $EnvFile) {
    $l = $line.Trim()
    if ($l -and -not $l.StartsWith('#') -and $l.Contains('=')) {
      $k, $v = $l.Split('=', 2)
      Set-Item -Path "env:$($k.Trim())" -Value $v.Trim()
    }
  }
  $env:PYTHONUNBUFFERED = '1'
}

function Test-PortOpen([int]$Port) {
  $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  return [bool]$c
}

# name, port (0 = none), working directory, executable, arguments
function Get-ArenaServices {
  $py = if ($env:ARENA_PYTHON) { $env:ARENA_PYTHON } else { 'python' }
  $list = @(
    @('api', 8000, $Repo, $py, '-m uvicorn arena.api.app:public_app --host 127.0.0.1 --port 8000'),
    @('admin', 8001, $Repo, $py, '-m uvicorn arena.api.app:admin_app --host 127.0.0.1 --port 8001'),
    @('gateway', 8002, $Repo, $py, '-m uvicorn arena.gateway.app:gateway_app --host 127.0.0.1 --port 8002'),
    @('proxy', 8003, $Repo, $py, '-m uvicorn arena.proxy.app:proxy_app --host 127.0.0.1 --port 8003'),
    @('camera', 8004, (Join-Path $Repo 'arena\spectator'), 'node', 'camera.js')
  )
  if ($env:ARENA_SEALED -eq '1') { $list += , @('smoke-worker', 0, $Repo, $py, '-m arena.runner.smoke_agent --worker') }
  if ($Admin) { $list += , @('website', 3000, (Join-Path $Repo 'web'), 'cmd.exe', '/c npx next dev -p 3000 -H 127.0.0.1') }
  return $list
}

function Start-ArenaPlatform {
  Import-PlatformEnv
  if (-not $env:ARENA_ADMIN_TOKEN -or $env:ARENA_ADMIN_TOKEN -like 'change-me*') { throw 'Set ARENA_ADMIN_TOKEN in deploy\platform.env.' }
  if ($Funnel -and $env:ARENA_DEV_AUTH -eq '1') { throw 'ARENA_DEV_AUTH=1 lets anyone sign in as anyone: set it to 0 before going public.' }
  New-Item -ItemType Directory -Force $Logs | Out-Null

  if ($env:ARENA_USE_COMPOSE -ne '0') {
    Write-Host 'Database and Redis (Docker)...'
    Push-Location $Repo
    & docker compose --profile platform up -d postgres redis | Out-Null
    for ($i = 0; $i -lt 30; $i++) {
      $health = (& docker inspect -f '{{.State.Health.Status}}' (& docker compose --profile platform ps -q postgres)) 2>$null
      if ($health -eq 'healthy') { break }
      Start-Sleep -Seconds 2
    }
    Pop-Location
  }

  $camModules = Join-Path $Repo 'arena\spectator\node_modules'
  if (-not (Test-Path $camModules)) {
    Write-Host 'Installing the camera service (first run)...'
    Push-Location (Join-Path $Repo 'arena\spectator'); & npm ci --no-audit --no-fund | Out-Null; Pop-Location
  }

  if (-not (Test-Path $PidFile)) { New-Item -ItemType File $PidFile | Out-Null }
  foreach ($s in Get-ArenaServices) {
    $name, $port, $dir, $exe, $argline = $s
    if ($port -and (Test-PortOpen $port)) { Write-Host ("  {0,-13} already running on {1}" -f $name, $port); continue }
    $p = Start-Process -PassThru -WindowStyle Hidden -WorkingDirectory $dir -FilePath $exe -ArgumentList $argline `
      -RedirectStandardOutput (Join-Path $Logs "$name.log") -RedirectStandardError (Join-Path $Logs "$name.err.log")
    Add-Content $PidFile "$name $($p.Id)"
    Write-Host ("  {0,-13} started (pid {1})" -f $name, $p.Id)
  }

  try {
    Invoke-WebRequest -UseBasicParsing http://127.0.0.1:11434/api/version -TimeoutSec 3 | Out-Null
  } catch {
    Write-Host 'Note: Ollama is not running; agents that think with local models need it (ollama serve).' -ForegroundColor Yellow
  }

  if ($Funnel) {
    Write-Host 'Publishing with Tailscale Funnel...'
    & tailscale funnel --bg 8000 | Out-Null
    & tailscale funnel --bg --https=8443 8002 | Out-Null
    & tailscale funnel --bg --https=10000 8004 | Out-Null
  }
  Start-Sleep -Seconds 6
  Show-ArenaStatus
}

function Stop-ArenaPlatform {
  if (Test-Path $PidFile) {
    foreach ($line in Get-Content $PidFile) {
      $name, $id = $line.Split(' ')
      if ($id) { & taskkill /PID $id /T /F 2>$null | Out-Null; Write-Host "  stopped $name" }
    }
    Remove-Item $PidFile
  }
  if ($Funnel) { & tailscale funnel reset | Out-Null; Write-Host '  Funnel off' }
  Write-Host 'Database and Redis keep running (docker compose --profile platform stop, to stop them).'
}

function Show-ArenaStatus {
  if (Test-Path $EnvFile) { Import-PlatformEnv }
  foreach ($s in Get-ArenaServices) {
    $name, $port = $s[0], $s[1]
    if (-not $port) { continue }
    $ok = Test-PortOpen $port
    $color = if ($ok) { 'Green' } else { 'Red' }
    Write-Host ("  {0,-13} {1,-6} {2}" -f $name, $port, $(if ($ok) { 'up' } else { 'down' })) -ForegroundColor $color
  }
  try {
    $dns = ((& tailscale status --json) | ConvertFrom-Json).Self.DNSName.TrimEnd('.')
    Write-Host ''
    Write-Host "Public addresses (when Funnel is on):"
    Write-Host "  NEXT_PUBLIC_API_URL     = https://$dns"
    Write-Host "  NEXT_PUBLIC_GATEWAY_URL = https://${dns}:8443"
    Write-Host "  NEXT_PUBLIC_GATEWAY_WS  = wss://${dns}:8443"
    Write-Host "  ARENA_CAMERA_URL        = https://${dns}:10000"
  } catch { }
  Write-Host "Logs: $Logs"
}

switch ($Command) {
  'start' { Start-ArenaPlatform }
  'stop' { Stop-ArenaPlatform }
  'status' { Show-ArenaStatus }
  'restart' { Stop-ArenaPlatform; Start-ArenaPlatform }
}
