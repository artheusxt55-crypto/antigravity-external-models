param(
  [string]$BridgeDir = (Join-Path $env:USERPROFILE ".antigravity-bridge"),
  [string]$AppAsar = "",
  [int]$DebugPort = 0,
  [switch]$SkipPatch,
  [switch]$Restore
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir

function Find-AppAsar {
  if ($AppAsar) {
    if (Test-Path -LiteralPath $AppAsar -PathType Container) {
      $p = Join-Path $AppAsar "resources\app.asar"
      if (Test-Path -LiteralPath $p) { return $p }
    }
    if (Test-Path -LiteralPath $AppAsar) { return $AppAsar }
    throw "app.asar not found at: $AppAsar"
  }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA "Programs\antigravity\resources\app.asar"),
    (Join-Path $env:PROGRAMFILES "Antigravity\resources\app.asar"),
    (Join-Path ${env:ProgramFiles(x86)} "Antigravity\resources\app.asar"),
    (Join-Path $env:LOCALAPPDATA "Programs\Antigravity\resources\app.asar")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  throw "Antigravity app.asar not found. Close Antigravity and pass -AppAsar '<path-to-app.asar>'."
}

$asar = Find-AppAsar
$backup = Join-Path (Split-Path -Parent $asar) "app.asar.orig"

if ($Restore) {
  if (-not (Test-Path -LiteralPath $backup)) { throw "Backup app.asar.orig not found next to app.asar. Close Antigravity before restoring." }
  Copy-Item -LiteralPath $backup -Destination $asar -Force
  Write-Host "Restored original app.asar from $backup"
  exit 0
}

if (-not (Test-Path -LiteralPath $BridgeDir)) {
  New-Item -ItemType Directory -Path $BridgeDir -Force | Out-Null
}
Copy-Item -LiteralPath (Join-Path $RepoRoot "bridge\bridge.js") -Destination (Join-Path $BridgeDir "bridge.js") -Force
$cfgPath = Join-Path $BridgeDir "config.json"
if (-not (Test-Path -LiteralPath $cfgPath)) {
  Copy-Item -LiteralPath (Join-Path $RepoRoot "bridge\config.example.json") -Destination $cfgPath -Force
  Write-Host "Created $cfgPath from config.example.json"
} else {
  Write-Host "Kept existing $cfgPath"
}
$bridgePath = Join-Path $BridgeDir "bridge.js"
Write-Host "Bridge files installed in $BridgeDir"

if ($SkipPatch) {
  Write-Host "Skipping app.asar patch (-SkipPatch)."
  exit 0
}

# Backup original once; always patch from the clean backup so re-runs are idempotent
$currentRaw = [System.IO.File]::ReadAllText($asar, [System.Text.Encoding]::GetEncoding(28591))
$currentPatched = $currentRaw.Contains("AGY_BRIDGE_AUTOSTART_START")
if (-not $currentPatched) {
  Copy-Item -LiteralPath $asar -Destination $backup -Force
  Write-Host "Backed up original asar to $backup"
} elseif (-not (Test-Path -LiteralPath $backup)) {
  throw "Current app.asar is already patched but backup $backup is missing. Reinstall/update Antigravity or restore the original before patching."
}
$extractArchive = $asar
$srcTmp = $null
if ($currentPatched) {
  $srcTmp = Join-Path $env:TEMP ("agy-source-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $srcTmp -Force | Out-Null
  Copy-Item -LiteralPath $backup -Destination (Join-Path $srcTmp "app.asar") -Force
  $unpacked = "$asar.unpacked"
  if (Test-Path -LiteralPath $unpacked) {
    Copy-Item -LiteralPath $unpacked -Destination (Join-Path $srcTmp "app.asar.unpacked") -Recurse -Force
  }
  $extractArchive = Join-Path $srcTmp "app.asar"
}

$tmp = Join-Path $env:TEMP ("agy-extract-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
  Write-Host "Extracting app.asar..."
  & npx --yes @electron/asar extract $extractArchive $tmp
  if ($LASTEXITCODE -ne 0) { throw "asar extract failed" }
  & node (Join-Path $ScriptDir "patch-files.js") $tmp $bridgePath $DebugPort
  if ($LASTEXITCODE -ne 0) { throw "patch-files.js failed" }
  $newAsar = Join-Path $env:TEMP ("app-" + [guid]::NewGuid().ToString("N") + ".asar")
  Write-Host "Repacking app.asar..."
  & npx --yes @electron/asar pack $tmp $newAsar --unpack-dir "node_modules/chrome-devtools-mcp" --unpack "icon.ico"
  if ($LASTEXITCODE -ne 0) { throw "asar pack failed" }
  Copy-Item -LiteralPath $newAsar -Destination $asar -Force
  Remove-Item -LiteralPath $newAsar -Force -ErrorAction SilentlyContinue
  Write-Host "Patched $asar"
  Write-Host ""
  Write-Host "Next steps:"
  Write-Host "  1. Edit $cfgPath and configure your provider API key."
  Write-Host "  2. Start (or restart) Antigravity. The bridge starts automatically."
  Write-Host "  3. Read $BridgeDir\bridge.log if something does not work."
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  if ($srcTmp) { Remove-Item -LiteralPath $srcTmp -Recurse -Force -ErrorAction SilentlyContinue }
}
