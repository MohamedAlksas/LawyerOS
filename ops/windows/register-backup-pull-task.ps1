<#
.SYNOPSIS
  Reversible, DISABLED-BY-DEFAULT Windows Task Scheduler installer/uninstaller
  for LawOffice OS T20 encrypted LAN backup pull (every 6h Africa/Cairo + AtStartup catch-up).
  Supports -DryRun and -OutputXmlPath for isolated verification without modifying Task Scheduler.
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'LawOfficeOS-T20-EncryptedBackupPull',
  [string]$ConfigPath = 'C:\ProgramData\LawOfficeBackup\lan-pull-config.json',
  [string]$DestinationDir = 'D:\LawOfficeEncryptedBackups',
  [string]$RepoRoot = '',
  [string]$RunAsUser = "$env:USERDOMAIN\$env:USERNAME",
  [string]$OutputXmlPath = '',
  [switch]$Enabled,
  [switch]$DryRun,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $RepoRoot) {
  $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
  $RepoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
}

function Set-BackupDestinationAcl {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,
    [Parameter(Mandatory = $true)]
    [string]$AuthorizedUser
  )
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
  }
  $resolved = (Resolve-Path -LiteralPath $Path).Path
  $icaclsArgs = @(
    $resolved,
    '/inheritance:r',
    '/grant:r', 'SYSTEM:(OI)(CI)F',
    '/grant:r', "${AuthorizedUser}:(OI)(CI)M",
    '/remove:g', 'Users', 'Authenticated Users', 'Everyone'
  )
  & icacls @icaclsArgs | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "ICACLS_FAILED: icacls exited with code $LASTEXITCODE for $resolved"
  }
  return $resolved
}

function Build-TaskSchedulerXml {
  param(
    [string]$WrapperPath,
    [string]$CfgPath,
    [bool]$IsEnabled
  )
  $escapedWrapper = [System.Security.SecurityElement]::Escape($WrapperPath)
  $escapedCfg = [System.Security.SecurityElement]::Escape($CfgPath)
  $enabledText = if ($IsEnabled) { 'true' } else { 'false' }
  $startBoundary = '2026-01-01T00:00:00'
  return @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>LawOffice OS T20 encrypted LAN backup pull (every 6h Africa/Cairo + AtStartup catch-up; disabled by default; read-only SFTP).</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>$startBoundary</StartBoundary>
      <Enabled>$enabledText</Enabled>
      <Repetition>
        <Interval>PT6H</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
    <BootTrigger>
      <Enabled>$enabledText</Enabled>
      <Delay>PT5M</Delay>
    </BootTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <Enabled>$enabledText</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "$escapedWrapper" -ConfigPath "$escapedCfg"</Arguments>
    </Exec>
  </Actions>
</Task>
"@
}

if ($Uninstall) {
  if ($DryRun) {
    Write-Output "DRY_RUN: Would unregister scheduled task '$TaskName'"
    exit 0
  }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Unregistered scheduled task '$TaskName'."
  } else {
    Write-Output "Scheduled task '$TaskName' was not registered."
  }
  exit 0
}

$wrapperPath = Join-Path $RepoRoot 'ops\windows\pull-encrypted-backup.ps1'
$xml = Build-TaskSchedulerXml -WrapperPath $wrapperPath -CfgPath $ConfigPath -IsEnabled ([bool]$Enabled)

if ($OutputXmlPath) {
  $outDir = Split-Path -Parent $OutputXmlPath
  if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  }
  [System.IO.File]::WriteAllText($OutputXmlPath, $xml, [System.Text.Encoding]::Unicode)
}

if ($DryRun) {
  Write-Output "DRY_RUN: Prepared Task Scheduler XML (enabled=$([bool]$Enabled)) for '$TaskName'."
  exit 0
}

Set-BackupDestinationAcl -Path $DestinationDir -AuthorizedUser $RunAsUser | Out-Null
Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null
Write-Output "Registered scheduled task '$TaskName' (enabled=$([bool]$Enabled))."
