<#
  Origo Grótta Harness: per-user sync (Windows).

  Runs as the signed-in user: from a scheduled task at logon and every few minutes, and once from
  the MSI. Brings this user's DeepSeek Harness profile to the newest Origo release on the feed that
  is tested with the DeepSeek Harness on this machine (the release bundled with the installer is
  only an offline fallback). Installs DeepSeek Harness first if it is missing. Waits quietly while
  DeepSeek Harness has not been opened yet. Never fails loudly.

    sync.ps1                         sync now
    sync.ps1 -Register [-Tenant <path>] [-MsiPath <path>]   (MSI install) copy tenant.json, add the task, sync
    sync.ps1 -Unregister             (MSI uninstall) remove the task
#>
param(
  [switch]$Register,
  [switch]$Unregister,
  [string]$Tenant = '',
  [string]$MsiPath = ''
)
$ErrorActionPreference = 'Continue'
$Here = Split-Path -Parent $PSCommandPath
$Payload = Join-Path $Here 'payload'
$TaskName = 'Origo Grotta Harness sync'
$LogDir = Join-Path $env:LOCALAPPDATA 'Origo\GrottaHarness\logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir 'sync.log'
function Write-Log([string]$Message) { Add-Content -Path $Log -Value ((Get-Date -Format s) + ' ' + $Message) }

if ($Unregister) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  exit 0
}

if ($Register) {
  # The organisation's tenant config only pre-fills the connection gate: from the ORIGO_TENANT
  # property, or a tenant.json next to the .msi.
  $source = ''
  if ($Tenant -and (Test-Path -LiteralPath $Tenant)) { $source = $Tenant }
  elseif ($MsiPath) {
    $beside = Join-Path (Split-Path -Parent $MsiPath) 'tenant.json'
    if (Test-Path -LiteralPath $beside) { $source = $beside }
  }
  if ($source) { Copy-Item -LiteralPath $source -Destination (Join-Path $Here 'tenant.json') -Force }

  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
    -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"')
  $atLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($atLogon, $every) -Settings $settings -Force | Out-Null
}

# DeepSeek Harness, wherever it is installed: usual folders, then its uninstall registration.
$app = $null
foreach ($c in @((Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'), (Join-Path $env:ProgramFiles 'DeepSeek Harness'))) {
  if ($c -and (Test-Path -LiteralPath $c)) { $app = $c; break }
}
if (-not $app) {
  $keys = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*')
  $entry = Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } | Select-Object -First 1
  if ($entry) { $app = $entry.InstallLocation.TrimEnd('\') }
}
if (-not $app -and $Register) {
  # Not installed: fetch the latest DeepSeek Harness from DeepSeek's own update feed and install it
  # (per-user, silently). Only a file with a valid Authenticode signature is run.
  try {
    $feed = 'https://download.deepseek.com/dsh-desk/feeds/win-x64'
    # DeepSeek's update channel has been "nightly" and is now "stable"; latest.yml has never existed.
    # The feed is served as binary, so .Content would be bytes: save it and read it as text.
    $yml = $null; $feedFile = Join-Path $env:TEMP 'origo-dsh-feed.yml'
    foreach ($channel in @('stable', 'nightly', 'latest')) {
      try { Invoke-WebRequest -UseBasicParsing "$feed/$channel.yml" -OutFile $feedFile; $yml = Get-Content -Raw -Encoding UTF8 $feedFile; break } catch { }
    }
    Remove-Item $feedFile -Force -ErrorAction SilentlyContinue
    if (-not $yml) { throw 'DeepSeek update feed not found' }
    # Values may be inline or folded onto the next line (url: >-), as DeepSeek's feed has them.
    $url = ([regex]::Match($yml, '(?m)^\s*-\s*url:\s*(?:[>|][-+]?\s*)?(\S+)')).Groups[1].Value
    $sha = ([regex]::Match($yml, '(?m)^\s*sha512:\s*(?:[>|][-+]?\s*)?(\S+)')).Groups[1].Value
    if ($url -notmatch '^https?://') { $url = "$feed/$url" }
    $setup = Join-Path $env:TEMP ([IO.Path]::GetFileName(([Uri]$url).AbsolutePath))
    Invoke-WebRequest -UseBasicParsing $url -OutFile $setup
    $hex = (Get-FileHash -Algorithm SHA512 -LiteralPath $setup).Hash
    $actual = [Convert]::ToBase64String([byte[]]($hex -split '(..)' -ne '' | ForEach-Object { [Convert]::ToByte($_, 16) }))
    if (-not $sha -or $actual -ne $sha) { throw 'DeepSeek Harness download does not match its published sha512' }
    $sig = Get-AuthenticodeSignature -FilePath $setup
    if ($sig.Status -ne 'Valid') { throw "DeepSeek Harness installer signature is $($sig.Status)" }
    Write-Log "Installing DeepSeek Harness from $url (signed by $($sig.SignerCertificate.Subject))"
    Start-Process -FilePath $setup -ArgumentList '/S' -Wait
    Remove-Item $setup -Force -ErrorAction SilentlyContinue
    foreach ($c in @((Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'), (Join-Path $env:ProgramFiles 'DeepSeek Harness'))) {
      if ($c -and (Test-Path -LiteralPath $c)) { $app = $c; break }
    }
  } catch { Write-Log "Could not install DeepSeek Harness: $($_.Exception.Message)" }
}
if (-not $app) { Write-Log 'DeepSeek Harness is not installed yet; will try again later.'; exit 0 }

$deps = Join-Path $app 'resources\runtime\primary-runtime\dependencies'
$node = @((Join-Path $deps 'node\node.exe'), (Join-Path $deps 'node\bin\node.exe')) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $node) { Write-Log "DeepSeek Harness at $app has no bundled Node where expected ($deps\node); cannot install."; exit 0 }

$arguments = @((Join-Path $Payload 'install.mjs'), 'sync', '--bundle', $Payload, '--app', $app)
$tenantFile = Join-Path $Here 'tenant.json'
if (Test-Path -LiteralPath $tenantFile) { $arguments += @('--config', $tenantFile) }

$output = & $node @arguments 2>&1 | Out-String
$status = $LASTEXITCODE
foreach ($line in ($output -split "`r?`n")) { if ($line) { Write-Log $line } }

if ($status -ne 0 -and $status -ne 3) { Write-Log "sync failed with status $status" }

# Lines the installer marks for the user become notifications.
$notes = @(($output -split "`r?`n") | Where-Object { $_ -like 'NOTIFY: *' } | ForEach-Object { $_.Substring(8) })
if ($notes.Count -gt 0) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $tip = New-Object System.Windows.Forms.NotifyIcon
    $tip.Icon = [System.Drawing.SystemIcons]::Information
    $tip.BalloonTipTitle = 'Grótta'
    $tip.BalloonTipText = ($notes -join ' ')
    $tip.Visible = $true
    $tip.ShowBalloonTip(10000)
    Start-Sleep -Seconds 10
    $tip.Dispose()
  } catch { }
}
exit 0
