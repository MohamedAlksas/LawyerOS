[CmdletBinding()]
param(
    [string]$OutPath = ""
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..\..'))
$sourceFile = Join-Path $scriptDir 'DiwanScannerHelper.cs'

if ([string]::IsNullOrWhiteSpace($OutPath)) {
    $OutPath = Join-Path $repoRoot 'work\t20-scanner\bin\DiwanScannerHelper.exe'
}
$resolvedOut = [System.IO.Path]::GetFullPath($OutPath)

$forbiddenPrefixes = @(
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot 'src')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot 'tools')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot 'public')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot '.next')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot '.git')).TrimEnd('\') + '\')
)
foreach ($prefix in $forbiddenPrefixes) {
    if ($resolvedOut.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to write compiled executable inside restricted repository directory: $resolvedOut"
    }
}

if (-not $resolvedOut.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Output path must end with .exe: $resolvedOut"
}

if (-not (Test-Path -LiteralPath $sourceFile -PathType Leaf)) {
    throw "Helper source file not found: $sourceFile"
}

$cscPath = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $cscPath -PathType Leaf)) {
    throw "Built-in .NET Framework 4.x x86 compiler not found at: $cscPath"
}

$outDir = Split-Path -Parent $resolvedOut
if (-not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}

& $cscPath `
    '/nologo' `
    '/platform:x86' `
    '/target:exe' `
    '/optimize+' `
    '/r:System.dll' `
    '/r:System.Drawing.dll' `
    '/r:System.Security.dll' `
    '/r:System.Windows.Forms.dll' `
    ("/out:" + $resolvedOut) `
    $sourceFile

if ($LASTEXITCODE -ne 0) {
    throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $resolvedOut).Hash.ToLowerInvariant()
Write-Output ("Built: {0}" -f $resolvedOut)
Write-Output ("SHA256: {0}" -f $hash)