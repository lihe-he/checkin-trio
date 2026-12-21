#requires -Version 5.1
<#
Registers a daily Windows Task Scheduler job for Checkin Trio.
Run this yourself; the tool does not install a scheduled task automatically.

Example:
  powershell -ExecutionPolicy Bypass -File .\scripts\install-trio-task.ps1 -Time 08:10

The task runs as the current user while that user is logged on (a locked screen
is still logged on). It uses Interactive logon, so it asks for no password.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [ValidatePattern('^([01]\d|2[0-3]):[0-5]\d$')]
    [string]$Time = '08:10',

    [ValidateNotNullOrEmpty()]
    [string]$TaskName = 'CheckinTrioDaily',

    [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($NodePath)) {
    $nodeCommand = Get-Command node -ErrorAction Stop
    $NodePath = $nodeCommand.Source
}
if (-not (Test-Path -LiteralPath $NodePath)) {
    throw "Node.js executable not found: $NodePath"
}

$projectRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).Path
$entry = Join-Path $projectRoot 'bin\dsh-checkin-all.js'
$runner = Join-Path $PSScriptRoot 'run-trio.ps1'
foreach ($required in @($entry, $runner)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Required file not found: $required" }
}

$powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '" -NodePath "' + $NodePath + '"'

# Touch the log directory now so Task Scheduler permissions are easy to verify.
$logDir = Join-Path $env:LOCALAPPDATA 'checkin-trio'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$action = New-ScheduledTaskAction -Execute $powershellExe -Argument $arguments -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$description = 'Checkin Trio: WorkBuddy, Doubao, ZCode daily check-in. Log: ' + (Join-Path $logDir 'cron.log')

if ($PSCmdlet.ShouldProcess($TaskName, "Register daily task at $Time")) {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description $description -Force | Out-Null
    Write-Host "Registered task '$TaskName' for daily $Time (current user, interactive logon)."
    Write-Host "Log: $(Join-Path $logDir 'cron.log')"
    Write-Host "Check: Get-ScheduledTask -TaskName '$TaskName' | Get-ScheduledTaskInfo"
    Write-Host "Run now: Start-ScheduledTask -TaskName '$TaskName'"
}
