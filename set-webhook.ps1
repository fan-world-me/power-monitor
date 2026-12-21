# Sets the Telegram webhook to the deployed Worker.
# Token is taken from env or .env and is NEVER printed.
#
#   .\set-webhook.ps1
#   $env:WORKER_URL = "https://your-worker.workers.dev"; .\set-webhook.ps1

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$envFile = Join-Path $PSScriptRoot '.env'
$fileValues = @{}
if (Test-Path -LiteralPath $envFile) {
  foreach ($line in (Get-Content -LiteralPath $envFile)) {
    $t = $line.Trim()
    if (-not $t -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
    $idx = $t.IndexOf('=')
    $fileValues[$t.Substring(0, $idx).Trim()] = $t.Substring($idx + 1).Trim().Trim('"', "'")
  }
}
function Get-Value([string]$name, [string]$fallback = '') {
  $v = [Environment]::GetEnvironmentVariable($name)
  if ([string]::IsNullOrWhiteSpace($v) -and $fileValues.ContainsKey($name)) { $v = $fileValues[$name] }
  if ([string]::IsNullOrWhiteSpace($v)) { $v = $fallback }
  return $v
}

$token = Get-Value 'BOT_TOKEN'
$workerUrl = Get-Value 'WORKER_URL' 'https://power-monitor.fan-world-me.workers.dev'
if ([string]::IsNullOrWhiteSpace($token)) { throw 'BOT_TOKEN is not set (env or .env)' }
$workerUrl = $workerUrl.TrimEnd('/')

try {
  # Neither the token nor the full request URI is written to the output.
  $response = Invoke-RestMethod -Method Post `
    -Uri "https://api.telegram.org/bot$token/setWebhook" `
    -Body @{ url = "$workerUrl/tg" } `
    -TimeoutSec 30
} catch {
  throw 'Telegram setWebhook failed (check BOT_TOKEN and network)'
}

if (-not $response.ok) { throw 'Telegram rejected setWebhook' }
if ($response.result -is [bool]) {
  Write-Host 'Webhook set (Telegram confirmed)'
} else {
  Write-Host "Webhook set: $($response.result.url)"
}
