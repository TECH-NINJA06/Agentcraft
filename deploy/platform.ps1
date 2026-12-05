<#
  Starts, stops and checks the whole platform on this machine (Windows PowerShell 5.1 or 7).

    deploy\platform.ps1 start            # database, Redis, API, admin API, live feed, proxy, camera
    deploy\platform.ps1 start -Funnel    # also publish the API, live feed and camera with Tailscale Funnel
    deploy\platform.ps1 start -Admin     # also the website on http://localhost:3000 (for the admin console)
    deploy\platform.ps1 start -Private   # the website too, for friends on your tailnet only (tailscale serve)
    deploy\platform.ps1 status
    deploy\platform.ps1 stop

  Settings come from deploy\platform.env (copy platform.env.example). Logs go to .run\platform\logs.
#>
param(
  [ValidateSet('start', 'stop', 'status', 'restart')][string]$Command = 'status',
  [switch]$Funnel,
  [switch]$Admin,
  [switch]$Private,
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
  if ($Private) { $list += , @('website', 3000, (Join-Path $Repo 'web'), 'cmd.exe', '/c npx next start -p 3000 -H 127.0.0.1') }
  elseif ($Admin) { $list += , @('website', 3000, (Join-Path $Repo 'web'), 'cmd.exe', '/c npx next dev -p 3000 -H 127.0.0.1') }
  return $list
}

# Private mode: everything behind `tailscale serve`, which only people on (or shared into) your tailnet
# can reach. The website is built with these addresses baked in, so it is rebuilt when they change.
$PrivatePorts = @{ web = 443; api = 8443; gateway = 9443; camera = 10443 }

function Get-TailnetName {
  $self = ((& tailscale status --json) | ConvertFrom-Json).Self
  if (-not $self -or -not $self.DNSName) { throw 'Tailscale is not running or not signed in (tailscale up).' }
  return @{ dns = $self.DNSName.TrimEnd('.'); ip = ($self.TailscaleIPs | Where-Object { $_ -like '100.*' } | Select-Object -First 1) }
}

# `tailscale serve` waits forever when Serve is not yet enabled on the tailnet: show its link instead.
function Invoke-TailscaleServe([int]$HttpsPort, [int]$LocalPort) {
  $out = Join-Path $State 'tailscale-serve.txt'
  $p = Start-Process -PassThru -NoNewWindow -FilePath 'tailscale' -ArgumentList 'serve', '--bg', "--https=$HttpsPort", "$LocalPort" `
    -RedirectStandardOutput $out -RedirectStandardError "$out.err"
  if (-not $p.WaitForExit(20000)) {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    $msg = (Get-Content $out, "$out.err" -ErrorAction SilentlyContinue) -join "`n"
    Write-Host ''
    Write-Host 'Tailscale Serve needs to be switched on for your tailnet (once). Open this link, approve it,' -ForegroundColor Yellow
    Write-Host 'then run the same start command again:' -ForegroundColor Yellow
    Write-Host $msg
    throw 'tailscale serve is not enabled yet'
  }
  if ($p.ExitCode -ne 0) { throw "tailscale serve failed: $((Get-Content $out, "$out.err" -ErrorAction SilentlyContinue) -join ' ')" }
}

function Initialize-PrivateSite {
  $t = Get-TailnetName
  $dns = $t.dns
  $env:ARENA_CAMERA_URL = "https://${dns}:$($PrivatePorts.camera)"
  if (-not $env:ARENA_CORS_ORIGINS -or $env:ARENA_CORS_ORIGINS -eq '*') { $env:ARENA_CORS_ORIGINS = "https://$dns" }
  else { $env:ARENA_CORS_ORIGINS = "$env:ARENA_CORS_ORIGINS,https://$dns" }
  # Minecraft listens on the tailnet address only, and the website tells friends to connect there.
  if (-not $env:ARENA_MC_BIND -or $env:ARENA_MC_BIND -eq '127.0.0.1') { $env:ARENA_MC_BIND = $t.ip }
  if (-not $env:ARENA_PUBLIC_MC_HOST -or $env:ARENA_PUBLIC_MC_HOST -eq '127.0.0.1') { $env:ARENA_PUBLIC_MC_HOST = $t.ip }

  $web = Join-Path $Repo 'web'
  $want = "https://${dns}:$($PrivatePorts.api)|https://${dns}:$($PrivatePorts.gateway)|$env:NEXT_PUBLIC_GITHUB_CLIENT_ID"
  $stamp = Join-Path $State 'web-build.txt'
  $built = (Test-Path (Join-Path $web '.next\BUILD_ID')) -and (Test-Path $stamp) -and ((Get-Content $stamp -Raw).Trim() -eq $want)
  if (-not $built) {
    if (Test-PortOpen 3000) { throw 'Something is already on port 3000 (a dev website?). Stop it first: the private site needs its own build.' }
    Write-Host 'Building the website for your tailnet (a minute or two)...'
    if (-not (Test-Path (Join-Path $web 'node_modules'))) { Push-Location $web; & npm ci --no-audit --no-fund | Out-Null; Pop-Location }
    $env:NEXT_PUBLIC_API_URL = "https://${dns}:$($PrivatePorts.api)"
    $env:NEXT_PUBLIC_GATEWAY_URL = "https://${dns}:$($PrivatePorts.gateway)"
    $env:NEXT_PUBLIC_GATEWAY_WS = "wss://${dns}:$($PrivatePorts.gateway)"
    Push-Location $web
    & cmd.exe /c 'npx next build > ..\.run\platform\logs\web-build.log 2>&1'
    $code = $LASTEXITCODE
    Pop-Location
    if ($code -ne 0) { throw "The website build failed: see $Logs\web-build.log" }
    Set-Content -Path $stamp -Value $want -Encoding utf8
  }
}

function Start-ArenaPlatform {
  Import-PlatformEnv
  if (-not $env:ARENA_ADMIN_TOKEN -or $env:ARENA_ADMIN_TOKEN -like 'change-me*') { throw 'Set ARENA_ADMIN_TOKEN in deploy\platform.env.' }
  if ($Funnel -and $env:ARENA_DEV_AUTH -eq '1') { throw 'ARENA_DEV_AUTH=1 lets anyone sign in as anyone: set it to 0 before going public.' }
  if ($Funnel -and $Private) { throw 'Pick one: -Private (your tailnet only) or -Funnel (the internet).' }
  New-Item -ItemType Directory -Force $Logs | Out-Null
  if ($Private) { Initialize-PrivateSite }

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
  if ($Private) {
    Invoke-TailscaleServe $PrivatePorts.web 3000
    Invoke-TailscaleServe $PrivatePorts.api 8000
    Invoke-TailscaleServe $PrivatePorts.gateway 8002
    Invoke-TailscaleServe $PrivatePorts.camera 8004
  }
  Start-Sleep -Seconds 6
  Show-ArenaStatus
  if ($Private) {
    $dns = (Get-TailnetName).dns
    Write-Host ''
    Write-Host "Send your friends this link:  https://$dns/play" -ForegroundColor Green
    Write-Host 'It only works for people on your tailnet: share this PC with them in Tailscale (Machines > Share).'
  }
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
  if ($Private) {
    # only our own ports: anything else you serve stays as it is
    foreach ($p in $PrivatePorts.Values) { & tailscale serve --https=$p off 2>$null | Out-Null }
    Write-Host '  tailnet site off'
  }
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
