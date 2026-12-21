# Generates secrets.yaml from .env (never prints values) and builds/flashes ESPHome.
#
#   .\build.ps1                    - compile + upload via OTA/mDNS
#   .\build.ps1 -Device 192.168.4.1 - upload to the ESP AP address
#   .\build.ps1 -CompileOnly       - validate and compile only
#
# .env and secrets.yaml are gitignored, so GitHub stays clean.

param(
  [string]$Device = '',
  [switch]$CompileOnly
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$envFile = Join-Path $PSScriptRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) { throw 'Missing .env' }

$values = @{}
foreach ($line in (Get-Content -LiteralPath $envFile)) {
  $t = $line.Trim()
  if (-not $t -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
  $i = $t.IndexOf('=')
  $values[$t.Substring(0, $i).Trim()] = $t.Substring($i + 1).Trim()
}

function Yaml([string]$v) {
  return '"' + $v.Replace('\', '\\').Replace('"', '\"') + '"'
}

foreach ($k in @('WIFI_SSID', 'WIFI_PASSWORD', 'BMS_MAC_ADDRESS',
                 'API_ENCRYPTION_KEY', 'OTA_PASSWORD', 'INGEST_URL', 'INGEST_SECRET')) {
  if (-not $values.ContainsKey($k) -or [string]::IsNullOrWhiteSpace($values[$k])) {
    throw "Missing $k in .env (the script does not print values)"
  }
}

$secretLines = New-Object 'System.Collections.Generic.List[string]'
$secretLines.Add('# Generated from .env by build.ps1. Do not edit and do not commit.')
$secretLines.Add('wifi_ssid: ' + (Yaml $values['WIFI_SSID']))
$secretLines.Add('wifi_password: ' + (Yaml $values['WIFI_PASSWORD']))
$secretLines.Add('bms_mac_address: ' + (Yaml $values['BMS_MAC_ADDRESS']))
$secretLines.Add('api_encryption_key: ' + (Yaml $values['API_ENCRYPTION_KEY']))
$secretLines.Add('ota_password: ' + (Yaml $values['OTA_PASSWORD']))
$secretLines.Add('ingest_url: ' + (Yaml $values['INGEST_URL']))
$secretLines.Add('ingest_secret: ' + (Yaml $values['INGEST_SECRET']))
Set-Content -LiteralPath (Join-Path $PSScriptRoot 'secrets.yaml') -Value $secretLines.ToArray() -Encoding UTF8
Write-Host 'secrets.yaml generated from .env (values not shown)'

# ESPHome writes progress to stderr; PowerShell 5.1 would treat it as an error.
$ErrorActionPreference = 'Continue'
if ($CompileOnly) {
  & python -m esphome compile jk-bms.yaml 2>&1
} elseif ($Device -ne '') {
  & python -m esphome run jk-bms.yaml --device $Device --no-logs 2>&1
} else {
  & python -m esphome run jk-bms.yaml --device OTA --no-logs 2>&1
}
if ($LASTEXITCODE -ne 0) { throw 'ESPHome failed' }
Write-Host 'ESPHome finished successfully'
