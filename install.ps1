# install.ps1 - Install the zyrk CLI from GitHub releases (latest) or npm (legacy).
#
# Usage:
#   irm https://raw.githubusercontent.com/kingjethro999/zyrk/main/install.ps1 | iex
#   .\install.ps1 -Version v0.9.9   # a specific release
#   .\install.ps1 -Npm              # legacy npm package
#
# npm carries zyrk only up to v0.8.9 while registry publishing is unavailable.
# Newer versions ship as package tarballs attached to GitHub releases, each
# with a SHA-256 file. The digest detects a corrupt or truncated download; it
# comes from the same release as the tarball, so it is not a signature.
#
# The tarball is installed with `npm install --global`, which also fetches
# zyrk's runtime dependencies from the npm registry. This bootstraps the CLI
# only: native project installation on Windows is not available yet.

param(
  [switch]$Npm,
  [string]$Version = $env:ZYRK_VERSION
)

$ErrorActionPreference = "Stop"
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$Repo = "kingjethro999/zyrk"
$NpmVersion = "0.8.9"

function Step($msg) { Write-Host "› " -ForegroundColor Cyan -NoNewline; Write-Host $msg }
function Ok($msg) { Write-Host "✓ " -ForegroundColor Green -NoNewline; Write-Host $msg }
function Note($msg) { Write-Host "  $msg" -ForegroundColor DarkGray }
function Die($msg) {
  Write-Host "✖ " -ForegroundColor Red -NoNewline
  Write-Host "zyrk install: $msg"
  exit 1
}

Write-Host ""
Write-Host "  zyrk " -NoNewline
Write-Host "installer" -ForegroundColor DarkGray
Write-Host ""

# --- prerequisites -----------------------------------------------------------

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Die "Node.js 24 or newer is required. Install it from https://nodejs.org and retry."
}
$nodeMajor = 0
$nodeMajorRaw = (& node -p "process.versions.node.split('.')[0]" 2>$null)
if (-not [int]::TryParse("$nodeMajorRaw".Trim(), [ref]$nodeMajor) -or $nodeMajor -lt 24) {
  Die "Node.js 24 or newer is required (found $(node -v))."
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Die "npm is required to place the zyrk executable on your PATH."
}
Ok "Node.js $(node -v) and npm $(npm -v)"

# --- install -----------------------------------------------------------------

if ($Npm) {
  Step "Installing zyrk@$NpmVersion from npm (legacy channel)"
  Note "npm cannot update past $NpmVersion; rerun without -Npm for the latest release."
  npm install --global "zyrk@$NpmVersion"
  if ($LASTEXITCODE -ne 0) { Die "npm could not install zyrk@$NpmVersion." }
} else {
  $work = Join-Path ([System.IO.Path]::GetTempPath()) ("zyrk-install-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $work | Out-Null
  try {
    if (-not $Version) {
      Step "Resolving the latest zyrk release"
      try {
        # Follow the releases/latest redirect instead of calling the rate-limited API.
        $latestResp = Invoke-WebRequest -Method Head -Uri "https://github.com/$Repo/releases/latest" `
          -UseBasicParsing -TimeoutSec 60
      } catch {
        Die "Could not reach GitHub. Check your network, or rerun with -Npm to install zyrk@$NpmVersion."
      }
      $finalUri = $null
      if ($latestResp.BaseResponse.ResponseUri) {
        $finalUri = $latestResp.BaseResponse.ResponseUri.AbsoluteUri
      } elseif ($latestResp.BaseResponse.RequestMessage -and $latestResp.BaseResponse.RequestMessage.RequestUri) {
        $finalUri = $latestResp.BaseResponse.RequestMessage.RequestUri.AbsoluteUri
      }
      $tagPrefix = "https://github.com/$Repo/releases/tag/"
      if (-not $finalUri -or -not $finalUri.StartsWith($tagPrefix, [System.StringComparison]::Ordinal)) {
        Die "GitHub returned an unexpected release URL. Pass a version with -Version vX.Y.Z."
      }
      $Version = $finalUri.Substring($tagPrefix.Length)
    }
    if ($Version -notmatch '^v') { $Version = "v$Version" }
    if ($Version -match '\.\.' -or $Version -notmatch '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$') {
      Die "Could not determine a valid release version (got '$Version'). Pass one with -Version vX.Y.Z."
    }

    # npm pack names the tarball <name>-<version>.tgz, for example zyrk-0.9.9.tgz.
    $asset = "zyrk-$($Version.Substring(1)).tgz"
    $base = "https://github.com/$Repo/releases/download/$Version"
    $tgz = Join-Path $work $asset
    $sumFile = Join-Path $work "$asset.sha256"

    Step "Downloading $asset from release $Version"
    try {
      Invoke-WebRequest -Uri "$base/$asset" -OutFile $tgz -UseBasicParsing -TimeoutSec 300
    } catch {
      Die "Release $Version has no downloadable '$asset'. Choose another release with -Version, or rerun with -Npm to install zyrk@$NpmVersion."
    }
    try {
      Invoke-WebRequest -Uri "$base/$asset.sha256" -OutFile $sumFile -UseBasicParsing -TimeoutSec 60
    } catch {
      Die "Release $Version does not publish '$asset.sha256', so the download cannot be checked. Refusing to install it."
    }

    $expected = (((Get-Content $sumFile -TotalCount 1) -split '\s+')[0]).Trim().ToLowerInvariant()
    if ($expected -notmatch '^[0-9a-f]{64}$') {
      Die "Release digest file for $asset is malformed. Refusing to install it."
    }
    $actual = (Get-FileHash -Algorithm SHA256 -Path $tgz).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
      Die "SHA-256 mismatch for $asset. The download is corrupt or was altered; nothing was installed."
    }
    Ok "SHA-256 matches the release digest"

    Step "Installing zyrk $($Version.Substring(1)) with npm"
    npm install --global -- $tgz
    if ($LASTEXITCODE -ne 0) { Die "npm could not install $asset. Check npm's global directory permissions and retry." }
  } finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
  }
}

# --- verify ------------------------------------------------------------------

if (-not (Get-Command zyrk -ErrorAction SilentlyContinue)) {
  Die "zyrk was installed but is not on PATH. Add npm's global bin directory to PATH."
}

$installed = (& zyrk --version 2>$null)
if (-not $installed) { $installed = "(version unavailable)" }
Write-Host ""
Ok "zyrk $installed is ready"
Note "Run 'zyrk --help' to get started."
Note "Update later by running this installer again."
Write-Host ""
