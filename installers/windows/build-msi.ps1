<#
  Builds the Windows installer (.msi) from a payload made by installers/build-payload.mjs.
  Needs the WiX v5 command line tool: dotnet tool install --global wix --version 5.*
  and its Util extension:               wix extension add --global WixToolset.Util.wixext/5.0.2

    pwsh installers/windows/build-msi.ps1 -PayloadDir installers/dist/payload -OutDir installers/dist

  Signing happens afterwards (signtool, or Azure Trusted Signing in CI) on the produced .msi.
#>
param(
  [Parameter(Mandatory = $true)][string]$PayloadDir,
  [Parameter(Mandatory = $true)][string]$OutDir
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $PSCommandPath
$payload = (Resolve-Path $PayloadDir).Path
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$out = (Resolve-Path $OutDir).Path

$manifest = Get-Content -Raw (Join-Path $payload 'manifest.json') | ConvertFrom-Json
# MSI versions are numeric major.minor.build; a prerelease suffix is dropped.
$version = ($manifest.version -replace '-.*$', '')
$msi = Join-Path $out "Grotta-for-DeepSeek-Harness-$($manifest.version).msi"

# wix build compiles and links only; ICE validation is the separate `wix msi validate` command.
wix build (Join-Path $here 'Product.wxs') `
  -ext WixToolset.Util.wixext `
  -d "Version=$version" -d "PayloadDir=$payload" -d "ScriptsDir=$here" `
  -arch x64 `
  -o $msi
if ($LASTEXITCODE -ne 0) { throw "wix build failed ($LASTEXITCODE)" }
Write-Output $msi
