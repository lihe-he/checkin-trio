#requires -Version 5.1
<#
Runs `node bin\dsh-checkin-all.js cron trio` from the project directory and
appends output to %LOCALAPPDATA%\checkin-trio\cron.log.
Intended for Task Scheduler; ASCII-only so Windows PowerShell 5.1 reads it.
#>
[CmdletBinding()]
param(
    [string]$NodePath = 'node'
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $projectRoot 'bin\dsh-checkin-all.js'
if (-not (Test-Path -LiteralPath $entry)) {
    throw "Checkin Trio entry point not found: $entry"
}
if (-not (Test-Path -LiteralPath $NodePath) -and -not (Get-Command $NodePath -ErrorAction SilentlyContinue)) {
    throw "Node.js not found: $NodePath"
}

$logDir = Join-Path $env:LOCALAPPDATA 'checkin-trio'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'cron.log'
if ((Test-Path -LiteralPath $log) -and ((Get-Item -LiteralPath $log).Length -gt 5MB)) {
    Move-Item -LiteralPath $log -Destination "$log.1" -Force
}

Set-Location -LiteralPath $projectRoot
try {
    & $NodePath $entry cron trio *>> $log
    exit $LASTEXITCODE
}
catch {
    "$(Get-Date -Format o) run-trio.ps1: $($_.Exception.Message)" | Out-File -FilePath $log -Append -Encoding utf8
    exit 1
}
