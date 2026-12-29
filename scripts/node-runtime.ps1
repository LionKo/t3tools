# Keep in sync with src/core/node-runtime.mjs (nodejs/node#62561).
function Test-T3NodeVersion([string]$Version) {
  if ($Version -notmatch '^v?(\d+)\.(\d+)\.(\d+)$') { return $false }
  $major = [int]$Matches[1]
  $minor = [int]$Matches[2]
  return ($major -eq 24 -and $minor -ge 16) -or ($major -eq 26 -and $minor -ge 1) -or $major -gt 26
}

function Get-T3PinnedNode([string]$Destination, [string]$CacheDir) {
  $pkg = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $version = $pkg.windowsRuntime.version
  $sha = $pkg.windowsRuntime.sha256
  if (!(Test-T3NodeVersion $version) -or $sha -notmatch '^[a-f0-9]{64}$') { throw 'Invalid Windows runtime pin' }
  $relative = "node-v$version-win-x64\node.exe"
  $target = Join-Path $Destination $relative
  if ((Test-Path -LiteralPath $target) -and (Get-FileHash -LiteralPath $target).Hash -eq $sha) { return $target }
  $parent = Split-Path -Parent $target
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
  $temp = Join-Path $parent ([guid]::NewGuid().ToString('N') + '.tmp')
  try {
    $cached = Join-Path $CacheDir $relative
    if ((Test-Path -LiteralPath $cached) -and (Get-FileHash -LiteralPath $cached).Hash -eq $sha) {
      Copy-Item -LiteralPath $cached -Destination $temp
    } else {
      Write-Host "Downloading verified T3Tools runtime Node.js v$version (win-x64)"
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$version/win-x64/node.exe" -OutFile $temp
    }
    if ((Get-FileHash -LiteralPath $temp).Hash -ne $sha) { throw 'Node.js SHA-256 mismatch' }
    Move-Item -LiteralPath $temp -Destination $target -Force
    return $target
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
}
