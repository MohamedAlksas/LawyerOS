[CmdletBinding()]
param(
    [string]$OutPath = ""
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..\..'))
$sourceFile = Join-Path $scriptDir 'DiwanTwainWorker.cs'
$encoderSourceFile = Join-Path $scriptDir 'DocumentImageEncoder.cs'

if ([string]::IsNullOrWhiteSpace($OutPath)) {
    $OutPath = Join-Path $repoRoot 'work\t20-scanner\bin\DiwanTwainWorker.exe'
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
    throw "Worker source file not found: $sourceFile"
}
if (-not (Test-Path -LiteralPath $encoderSourceFile -PathType Leaf)) {
    throw "Encoder source file not found: $encoderSourceFile"
}

$cscPath = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $cscPath -PathType Leaf)) {
    throw "Built-in .NET Framework 4.x x86 compiler not found at: $cscPath"
}

$presentationCore = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\WPF\PresentationCore.dll'
$windowsBase = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\WPF\WindowsBase.dll'
$systemXaml = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\System.Xaml.dll'
foreach ($refPath in @($presentationCore, $windowsBase, $systemXaml)) {
    if (-not (Test-Path -LiteralPath $refPath -PathType Leaf)) {
        throw "Required .NET Framework 4.x WPF assembly not found at: $refPath"
    }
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
    '/r:System.Windows.Forms.dll' `
    ("/r:" + $presentationCore) `
    ("/r:" + $windowsBase) `
    ("/r:" + $systemXaml) `
    ("/out:" + $resolvedOut) `
    $sourceFile `
    $encoderSourceFile

if ($LASTEXITCODE -ne 0) {
    throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $resolvedOut).Hash.ToLowerInvariant()
Write-Output ("Built: {0}" -f $resolvedOut)
Write-Output ("SHA256: {0}" -f $hash)