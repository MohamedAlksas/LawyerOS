<#
.SYNOPSIS
  Thin Windows wrapper for the LawOffice OS T20 encrypted LAN backup pull.
  Reads non-secret connection paths from a restricted local JSON config file
  located outside the repository and outside cloud-synced folders.
  Zero secrets are passed on the command line or logged.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ConfigPath,

  [string]$RepoRoot = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $RepoRoot) {
  $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
  $RepoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
}

if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
  Write-Error "LAN_PULL_CONFIG_MISSING: Config file not found at $ConfigPath"
  exit 2
}

$cfg = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
if (-not $cfg.destinationDir) {
  Write-Error 'LAN_PULL_CONFIG_INVALID: destinationDir is required in config JSON'
  exit 2
}

$scriptPath = Join-Path $RepoRoot 'ops\scripts\backup-replication\lan-pull.mjs'
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
  Write-Error "LAN_PULL_SCRIPT_MISSING: $scriptPath"
  exit 2
}

$nodeArgs = @(
  $scriptPath,
  '--config', $ConfigPath,
  '--dest-dir', [string]$cfg.destinationDir
)
if ($cfg.statusLedgerPath) {
  $nodeArgs += @('--status-ledger', [string]$cfg.statusLedgerPath)
}

& node @nodeArgs
exit $LASTEXITCODE
