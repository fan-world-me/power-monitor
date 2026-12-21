# Puts Worker secrets into Cloudflare from environment variables or local .env.
# Values are NEVER printed to the console.
#
#   $env:BOT_TOKEN     = "..."
#   $env:CHAT_ID       = "123456789"
#   $env:INGEST_SECRET = "..."
#   .\set-secrets.ps1
#
# Alternatively fill .env using .env.example as a template and just run the script.

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$envFile = Join-Path $PSScriptRoot '.env'
$fileValues = @{}
if (Test-Path -LiteralPath $envFile) {
  foreach ($line in (Get-Content -LiteralPath $envFile)) {
    $t = $line.Trim()
    if (-not $t -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
    $idx = $t.IndexOf('=')
    $key = $t.Substring(0, $idx).Trim()
    $val = $t.Substring($idx + 1).Trim().Trim('"', "'")
    $fileValues[$key] = $val
  }
}

function Get-SecretValue([string]$name) {
  $v = [Environment]::GetEnvironmentVariable($name)
  if ([string]::IsNullOrWhiteSpace($v) -and $fileValues.ContainsKey($name)) {
    $v = $fileValues[$name]
  }
  if ([string]::IsNullOrWhiteSpace($v)) {
    throw "Missing value for $name (set env var or .env entry)"
  }
  return $v
}

foreach ($name in @('BOT_TOKEN', 'CHAT_ID', 'INGEST_SECRET')) {
  $value = Get-SecretValue $name
  # Wrangler reads the value from stdin; only the secret name is shown.
  $out = $value | wrangler secret put $name 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Failed to store $name : $out" }
  Write-Host "OK: $name stored"
}

Write-Host 'Done. Wrangler has already uploaded a new version with the secrets.'
