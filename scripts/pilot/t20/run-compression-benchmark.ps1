[CmdletBinding()]
param(
    [string]$OutDir = "",
    [string]$Adf3Pdf = "C:\Users\Alksas\.codex\visualizations\2026\12\21\01a29a38-5cfa-7060-a04d-8302dac5487d\Fix49\Ricoh-After-Cleaning-60389246\ADF3.pdf",
    [string]$BinPath = ""
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..\..\..'))
$workerDir = Join-Path $repoRoot 'tools\ricoh-twain-worker'
$encoderSource = Join-Path $workerDir 'DocumentImageEncoder.cs'
$testSource = Join-Path $workerDir 'TestImageEncoder.cs'

if ([string]::IsNullOrWhiteSpace($BinPath)) {
    $BinPath = Join-Path $repoRoot 'work\t20-scanner\bin\TestImageEncoder.exe'
}
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $repoRoot 'work\t20-scanner\benchmark'
}

$resolvedBin = [System.IO.Path]::GetFullPath($BinPath)
$resolvedOutDir = [System.IO.Path]::GetFullPath($OutDir)

$forbiddenPrefixes = @(
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot 'src')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot 'tools')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot 'public')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot '.next')).TrimEnd('\') + '\'),
    ([System.IO.Path]::GetFullPath((Join-Path $repoRoot '.git')).TrimEnd('\') + '\')
)
foreach ($prefix in $forbiddenPrefixes) {
    if ($resolvedBin.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to write benchmark executable inside restricted repository directory: $resolvedBin"
    }
    if ($resolvedOutDir.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to write benchmark outputs inside restricted repository directory: $resolvedOutDir"
    }
}

if (-not $resolvedBin.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "BinPath must end with .exe: $resolvedBin"
}

foreach ($src in @($encoderSource, $testSource)) {
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
        throw "Required source file not found: $src"
    }
}

$cscPath = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
$presentationCore = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\WPF\PresentationCore.dll'
$windowsBase = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\WPF\WindowsBase.dll'
$systemXaml = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\System.Xaml.dll'
foreach ($req in @($cscPath, $presentationCore, $windowsBase, $systemXaml)) {
    if (-not (Test-Path -LiteralPath $req -PathType Leaf)) {
        throw "Required .NET Framework 4.x component not found: $req"
    }
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $resolvedBin) | Out-Null
New-Item -ItemType Directory -Force -Path $resolvedOutDir | Out-Null

& $cscPath `
    '/nologo' `
    '/platform:x86' `
    '/target:exe' `
    '/optimize+' `
    '/main:DiwanTwainWorker.TestImageEncoder' `
    '/r:System.dll' `
    '/r:System.Drawing.dll' `
    '/r:System.Windows.Forms.dll' `
    ("/r:" + $presentationCore) `
    ("/r:" + $windowsBase) `
    ("/r:" + $systemXaml) `
    ("/out:" + $resolvedBin) `
    $encoderSource `
    $testSource

if ($LASTEXITCODE -ne 0) {
    throw "csc.exe compilation of TestImageEncoder.exe failed with exit code $LASTEXITCODE"
}

$exeArgs = @('--out-dir', $resolvedOutDir)
if (-not [string]::IsNullOrWhiteSpace($Adf3Pdf) -and (Test-Path -LiteralPath $Adf3Pdf -PathType Leaf)) {
    $exeArgs += @('--adf3-pdf', $Adf3Pdf)
}

& $resolvedBin @exeArgs
$exitCode = $LASTEXITCODE

$jsonPath = Join-Path $resolvedOutDir 'benchmark-results.json'
$mdPath = Join-Path $resolvedOutDir 'benchmark-summary.md'
Write-Output ("Benchmark JSON: {0}" -f $jsonPath)
Write-Output ("Benchmark Summary: {0}" -f $mdPath)

if ($exitCode -ne 0) {
    exit $exitCode
}
exit 0