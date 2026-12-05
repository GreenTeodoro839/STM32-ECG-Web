#requires -Version 5.1
<#
.SYNOPSIS
    One-click deployment for the ECG-IoT v2 dashboard + FastAPI backend.

.DESCRIPTION
    Builds dashboard/dist, uploads it atomically to /srv/apps/ecg/public,
    syncs the backend to /srv/apps/ecg/backend (preserving .env and .venv),
    installs Python dependencies when requirements.txt changes,
    restarts ecg.service and verifies http://127.0.0.1:8010/api/health.
#>
[CmdletBinding()]
param(
    [string]$HostName = "server",
    [switch]$SkipBuild,
    [switch]$BackendOnly,
    [switch]$FrontendOnly,
    [switch]$InstallDeps
)

$ErrorActionPreference = "Stop"

function Write-Step { param([string]$Message) Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Message) Write-Host "OK: $Message" -ForegroundColor Green }
function Write-Warn { param([string]$Message) Write-Host "WARN: $Message" -ForegroundColor Yellow }

function ConvertTo-PosixPath {
    param([Parameter(Mandatory = $true)][string]$Path)
    return ($Path -replace '\\', '/')
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$Description
    )
    Write-Step $Description
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Description failed with exit code $LASTEXITCODE"
    }
}

function Write-RemoteScript {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $normalized = $Content.Replace("`r`n", "`n")
    $encoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
    [System.IO.File]::WriteAllText($Path, $normalized, $encoding)
}

function Invoke-RemoteScript {
    param(
        [Parameter(Mandatory = $true)][string]$LocalPath,
        [Parameter(Mandatory = $true)][string]$RemoteName,
        [Parameter(Mandatory = $true)][string]$Description
    )
    $remotePath = "$RemoteTmpDir/$RemoteName"
    Invoke-Native -FilePath $Scp -Arguments @((ConvertTo-PosixPath $LocalPath), "${HostName}:$remotePath") -Description "upload $RemoteName"
    Invoke-Native -FilePath $Ssh -Arguments @($HostName, "bash $remotePath") -Description $Description
}

function Invoke-Remote {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string]$Description
    )
    Invoke-Native -FilePath $Ssh -Arguments @($HostName, $Command) -Description $Description
}

if ($BackendOnly.IsPresent -and $FrontendOnly.IsPresent) {
    throw "BackendOnly and FrontendOnly cannot be used together."
}

$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }
$DashboardDir = Join-Path $Root "dashboard"
$ServerDir = Join-Path $Root "server"

$RemoteBase = "/srv/apps/ecg"
$RemotePublic = "$RemoteBase/public"
$RemoteBackend = "$RemoteBase/backend"
$RemoteUnit = "/etc/systemd/system/ecg.service"
$ServiceName = "ecg"
$RemoteOwner = "www-data:www-data"
$HealthUrl = "http://127.0.0.1:8010/api/health"

$Suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)
$RemoteTmpDir = "/tmp/ecg-deploy-$Suffix"
$LocalTmp = Join-Path ([System.IO.Path]::GetTempPath()) "ecg-deploy-$Suffix"

$Npm = $null; $Tar = $null; $Scp = $null; $Ssh = $null
$RemoteTmpCreated = $false

try {
    New-Item -ItemType Directory -Force -Path $LocalTmp | Out-Null

    $Npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
    if (-not $Npm) { $Npm = (Get-Command npm -ErrorAction SilentlyContinue).Source }
    $Tar = (Get-Command tar -ErrorAction SilentlyContinue).Source
    $Scp = (Get-Command scp -ErrorAction SilentlyContinue).Source
    $Ssh = (Get-Command ssh -ErrorAction SilentlyContinue).Source

    foreach ($tool in @(@("npm", $Npm), @("tar", $Tar), @("scp", $Scp), @("ssh", $Ssh))) {
        if (-not $tool[1]) { throw "$($tool[0]) was not found in PATH." }
    }

    if (-not (Test-Path (Join-Path $DashboardDir "package.json"))) { throw "dashboard/package.json not found" }
    if (-not (Test-Path (Join-Path $ServerDir "app"))) { throw "server/app not found" }
    $UnitSource = Join-Path $ServerDir "deploy/ecg.service"
    if (-not (Test-Path $UnitSource)) { throw "server/deploy/ecg.service not found" }

    Invoke-Remote "id -u www-data >/dev/null" "verify www-data user exists"
    Invoke-Remote "mkdir -p $RemoteTmpDir" "create remote temp directory $RemoteTmpDir"
    $RemoteTmpCreated = $true

    if (-not $BackendOnly.IsPresent) {
        if (-not $SkipBuild.IsPresent) {
            Push-Location $DashboardDir
            try {
                Invoke-Native -FilePath $Npm -Arguments @("run", "build") -Description "build dashboard (npm run build)"
            }
            finally { Pop-Location }
        }
        else {
            Write-Warn "SkipBuild: reusing existing dashboard/dist"
        }

        $DistDir = Join-Path $DashboardDir "dist"
        if (-not (Test-Path (Join-Path $DistDir "index.html"))) { throw "dashboard/dist/index.html not found" }

        $FrontTar = Join-Path $LocalTmp "frontend.tar.gz"
        Push-Location $LocalTmp
        try {
            Invoke-Native -FilePath $Tar -Arguments @("-czf", "frontend.tar.gz", "-C", (ConvertTo-PosixPath $DistDir), ".") -Description "package dashboard/dist"
        }
        finally { Pop-Location }

        Invoke-Native -FilePath $Scp -Arguments @((ConvertTo-PosixPath $FrontTar), "${HostName}:$RemoteTmpDir/frontend.tar.gz") -Description "upload frontend bundle"

        $FrontScript = @'
set -euo pipefail
PUBLIC="__REMOTE_PUBLIC__"
TAR="__REMOTE_TMP__/frontend.tar.gz"
OWNER="__REMOTE_OWNER__"
WORK="__REMOTE_TMP__/public.new"
OLD="${PUBLIC}.old.$$"
rollback() {
  if [ ! -d "$PUBLIC" ] && [ -d "$OLD" ]; then mv "$OLD" "$PUBLIC"; fi
}
trap rollback EXIT
rm -rf "$WORK"
mkdir -p "$WORK"
tar -xzf "$TAR" -C "$WORK"
mkdir -p "$(dirname "$PUBLIC")"
if [ -d "$PUBLIC" ]; then mv "$PUBLIC" "$OLD"; fi
mv "$WORK" "$PUBLIC"
find "$PUBLIC" -type d -exec chmod 755 {} +
find "$PUBLIC" -type f -exec chmod 644 {} +
chown -R "$OWNER" "$PUBLIC"
trap - EXIT
rm -rf "$OLD" "${PUBLIC}.old"
echo "frontend deployed to $PUBLIC"
'@
        $FrontScript = $FrontScript.Replace("__REMOTE_PUBLIC__", $RemotePublic).Replace("__REMOTE_TMP__", $RemoteTmpDir).Replace("__REMOTE_OWNER__", $RemoteOwner)
        $FrontScriptPath = Join-Path $LocalTmp "deploy-frontend.sh"
        Write-RemoteScript -Path $FrontScriptPath -Content $FrontScript
        Invoke-RemoteScript -LocalPath $FrontScriptPath -RemoteName "deploy-frontend.sh" -Description "atomically replace $RemotePublic"
        Write-Ok "frontend deployed to $RemotePublic"
    }

    if (-not $FrontendOnly.IsPresent) {
        $BackendTar = Join-Path $LocalTmp "backend.tar.gz"
        Push-Location $LocalTmp
        try {
            Invoke-Native -FilePath $Tar -Arguments @(
                "-czf", "backend.tar.gz",
                "--exclude=__pycache__", "--exclude=*.pyc",
                "-C", (ConvertTo-PosixPath $ServerDir),
                "app", "tools", "requirements.txt", ".env.example", "deploy"
            ) -Description "package backend"
        }
        finally { Pop-Location }

        Invoke-Native -FilePath $Scp -Arguments @((ConvertTo-PosixPath $BackendTar), "${HostName}:$RemoteTmpDir/backend.tar.gz") -Description "upload backend bundle"

        $BackendScript = @'
set -euo pipefail
BASE="__REMOTE_BACKEND__"
TMP="__REMOTE_TMP__"
OWNER="__REMOTE_OWNER__"
WORK="$TMP/backend"
restore() {
  if [ ! -d "$BASE/app" ] && [ -d "$BASE/app.old" ]; then mv "$BASE/app.old" "$BASE/app"; fi
  if [ ! -d "$BASE/tools" ] && [ -d "$BASE/tools.old" ]; then mv "$BASE/tools.old" "$BASE/tools"; fi
}
trap restore EXIT
rm -rf "$WORK"
mkdir -p "$WORK"
tar -xzf "$TMP/backend.tar.gz" -C "$WORK"
mkdir -p "$BASE"
rm -rf "$BASE/app.old" "$BASE/tools.old"
if [ -d "$BASE/app" ]; then mv "$BASE/app" "$BASE/app.old"; fi
mv "$WORK/app" "$BASE/app"
if [ -d "$BASE/tools" ]; then mv "$BASE/tools" "$BASE/tools.old"; fi
mv "$WORK/tools" "$BASE/tools"
install -m 644 "$WORK/requirements.txt" "$BASE/requirements.txt"
install -m 644 "$WORK/.env.example" "$BASE/.env.example"
mkdir -p "$BASE/deploy"
install -m 644 "$WORK/deploy/ecg.service" "$BASE/deploy/ecg.service"
rm -rf "$BASE/app.old" "$BASE/tools.old"
trap - EXIT
if [ ! -f "$BASE/.env" ]; then
  install -m 640 -g www-data "$BASE/.env.example" "$BASE/.env"
  echo "WARN: created $BASE/.env from .env.example"
fi
chown -R "$OWNER" "$BASE/app" "$BASE/tools" "$BASE/deploy"
chown "$OWNER" "$BASE/requirements.txt" "$BASE/.env.example"
if ! cmp -s "$BASE/deploy/ecg.service" "__REMOTE_UNIT__"; then
  install -m 644 "$BASE/deploy/ecg.service" "__REMOTE_UNIT__"
  systemctl daemon-reload
fi
systemctl enable "__REMOTE_SERVICE__" >/dev/null 2>&1 || true
echo "backend synced to $BASE"
'@
        $BackendScript = $BackendScript.Replace("__REMOTE_BACKEND__", $RemoteBackend).Replace("__REMOTE_TMP__", $RemoteTmpDir).Replace("__REMOTE_OWNER__", $RemoteOwner).Replace("__REMOTE_SERVICE__", $ServiceName).Replace("__REMOTE_UNIT__", $RemoteUnit)
        $BackendScriptPath = Join-Path $LocalTmp "deploy-backend.sh"
        Write-RemoteScript -Path $BackendScriptPath -Content $BackendScript
        Invoke-RemoteScript -LocalPath $BackendScriptPath -RemoteName "deploy-backend.sh" -Description "sync backend to $RemoteBackend"
        Write-Ok "backend synced"

        $LocalHash = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $ServerDir "requirements.txt")).Hash.ToLower()
        $RemoteHash = ""
        try {
            $HashText = (& $Ssh $HostName "cat $RemoteBackend/.venv/.requirements.sha256 2>/dev/null" | Out-String).Trim()
            if ($HashText) { $RemoteHash = ($HashText -split "\s+")[0].ToLower() }
        }
        catch { $RemoteHash = "" }

        & $Ssh $HostName "test -x $RemoteBackend/.venv/bin/python"
        $VenvMissing = ($LASTEXITCODE -ne 0)

        if ($InstallDeps.IsPresent -or $VenvMissing -or ($RemoteHash -ne $LocalHash)) {
            $InstallScript = @'
set -euo pipefail
BASE="__REMOTE_BACKEND__"
cd "$BASE"
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv
fi
.venv/bin/python -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else "Python 3.11+ required")'
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r requirements.txt
HASH=$(sha256sum requirements.txt | awk '{print $1}')
printf '%s\n' "$HASH" > .venv/.requirements.sha256
'@
            $InstallScript = $InstallScript.Replace("__REMOTE_BACKEND__", $RemoteBackend)
            $InstallScriptPath = Join-Path $LocalTmp "install-deps.sh"
            Write-RemoteScript -Path $InstallScriptPath -Content $InstallScript
            Invoke-RemoteScript -LocalPath $InstallScriptPath -RemoteName "install-deps.sh" -Description "install Python dependencies"
            Write-Ok "Python dependencies installed"
        }
        else {
            Write-Ok "Python dependencies up to date"
        }

        $RestartScript = @'
set -euo pipefail
SERVICE="__REMOTE_SERVICE__"
HEALTH="__HEALTH_URL__"
systemctl restart "$SERVICE"
sleep 2
ACTIVE=$(systemctl is-active "$SERVICE" 2>/dev/null || true)
echo "$SERVICE is-active: $ACTIVE"
if [ "$ACTIVE" != "active" ]; then
  systemctl status --no-pager -l "$SERVICE" || true
  journalctl -u "$SERVICE" -n 40 --no-pager || true
  exit 1
fi
curl -sf --max-time 5 "$HEALTH"
echo ""
'@
        $RestartScript = $RestartScript.Replace("__REMOTE_SERVICE__", $ServiceName).Replace("__HEALTH_URL__", $HealthUrl)
        $RestartScriptPath = Join-Path $LocalTmp "restart-service.sh"
        Write-RemoteScript -Path $RestartScriptPath -Content $RestartScript
        Invoke-RemoteScript -LocalPath $RestartScriptPath -RemoteName "restart-service.sh" -Description "restart $ServiceName and verify health"
        Write-Ok "$ServiceName healthy at $HealthUrl"
    }

    Write-Host ""
    Write-Host "Deployment completed." -ForegroundColor Green
}
finally {
    if ($RemoteTmpCreated -and $Ssh -and $RemoteTmpDir) {
        try { & $Ssh $HostName "rm -rf $RemoteTmpDir" 2>$null | Out-Null } catch {}
    }
    if ($LocalTmp -and (Test-Path $LocalTmp)) {
        try { Remove-Item -Recurse -Force $LocalTmp } catch {}
    }
}
