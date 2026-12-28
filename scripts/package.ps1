<#
  Build a portable, zero-install package.

  Result: dist/JYSHarness/  (double-click jysharness.cmd, no Node required)
          dist/JYSHarness-<version>-win-x64.zip

  Usage:
    .\scripts\package.ps1                 # full package with bundled node.exe
    .\scripts\package.ps1 -NoRuntime      # source-only (requires Node on PATH)
    .\scripts\package.ps1 -NoZip          # skip archive

  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads .ps1 without a
  BOM as ANSI, and CJK comments can then break parsing.
#>
param(
  [string]$OutDir = (Join-Path (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)) "dist"),
  [switch]$NoRuntime,
  [switch]$NoZip,
  [switch]$InstallerPayload
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$version = (Get-Content (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$app = Join-Path $OutDir "JYSHarness"

Write-Host "JYSHarness $version -> $app"
if (Test-Path -LiteralPath $app) {
  if ($InstallerPayload) { throw "Installer staging directory already exists: $app" }
  Remove-Item -Recurse -Force -LiteralPath $app
}
New-Item -ItemType Directory -Force -Path $app | Out-Null

# Application files. The optional TypeScript parser is copied separately below.
$files = @("package.json", "scripts\sandbox\jys-sandbox.cs",
  "scripts\templates\plugin\README.md.tpl", "scripts\templates\plugin\index.ts.tpl",
  "scripts\templates\plugin\plugin.json.tpl", "scripts\templates\plugin\skills\example\SKILL.md.tpl")
if (Test-Path -LiteralPath (Join-Path $root "src")) {
  $files += Get-ChildItem -LiteralPath (Join-Path $root "src") -Recurse -File |
    Where-Object { $_.Extension -in @(".ts", ".js", ".css", ".html") } |
    ForEach-Object { $_.FullName.Substring($root.Length + 1) } |
    Where-Object { $_ -notmatch '[\\/]\.(harness|jysharness|git)[\\/]' }
} elseif ($InstallerPayload) {
  throw "Missing application source"
}
if (-not $InstallerPayload) {
  # Never recurse through local documentation, browser profiles or demo sessions.
  $files += @("jys.cmd", "jys.ps1", "README.md", "QUICKSTART.md", "ARCHITECTURE.md", "DESKTOP.md", "PLUGINS.md",
    "examples\demo-workspace\README.md", "examples\hooks\guard-secrets.mjs", "examples\mock-scenario.json",
    "examples\settings.example.json", "examples\worktree-behavior.json",
    "examples\plugins\ci-health\index.ts", "examples\plugins\ci-health\plugin.json", "examples\plugins\ci-health\stress.py",
    "examples\plugins\npm-scripts\index.ts", "examples\plugins\npm-scripts\plugin.json")
  $files += @("desktop", "permission", "rules", "workspace", "delete", "settings", "worktrees", "plugins", "real-model", "thinking") |
    ForEach-Object { "docs\$_" + ".png" }
}
foreach ($name in $files) {
  $from = Join-Path $root $name
  if (-not $InstallerPayload -and -not (Test-Path -LiteralPath $from -PathType Leaf)) { continue }
  $to = Join-Path $app $name
  New-Item -ItemType Directory -Force -Path (Split-Path $to) | Out-Null
  Copy-Item -Force -LiteralPath $from -Destination $to
}

# Only the parser bundle and notices are needed. No package manager is required at runtime.
$typescript = Join-Path $root "node_modules\typescript"
if (Test-Path (Join-Path $typescript "lib\typescript.js")) {
  $parser = Join-Path $app "node_modules\typescript"
  New-Item -ItemType Directory -Force -Path (Join-Path $parser "lib") | Out-Null
  foreach ($entry in @("lib\typescript.js", "package.json", "LICENSE.txt", "ThirdPartyNoticeText.txt")) {
    Copy-Item -LiteralPath (Join-Path $typescript $entry) -Destination (Join-Path $parser $entry)
  }
} else {
  Write-Warning "TypeScript not installed. JS/TS conflict review will use text evidence only."
}

# Optional isolated JS behavior probes. Keep the WASM files and package notices together.
foreach ($name in @("quickjs-emscripten", "quickjs-emscripten-core", "@jitl\quickjs-ffi-types",
    "@jitl\quickjs-wasmfile-release-sync", "@jitl\quickjs-wasmfile-debug-sync",
    "@jitl\quickjs-wasmfile-release-asyncify", "@jitl\quickjs-wasmfile-debug-asyncify")) {
  $from = Join-Path $root "node_modules\$name"
  if (Test-Path $from) {
    $target = Join-Path $app "node_modules\$name"
    New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
    Copy-Item -Recurse -Force $from $target
  } elseif ($InstallerPayload) {
    throw "Missing $name. Run npm ci before building."
  }
}

# launcher templates are real files on purpose: generating them by string
# concatenation silently eats backslashes (runtime\node.exe -> newline + ode.exe)
$templates = Join-Path $root "scripts\templates"
if (-not $InstallerPayload) {
  foreach ($t in @("jysharness.cmd", "jysharness.vbs", "install-shortcut.ps1")) {
    Copy-Item -Force (Join-Path $templates $t) (Join-Path $app $t)
  }
}

# bundled runtime: the portable build must not depend on the target machine
if (-not $NoRuntime) {
  $runtime = Join-Path $app "runtime"
  New-Item -ItemType Directory -Force -Path $runtime | Out-Null
  Copy-Item -Force (Get-Command node).Source (Join-Path $runtime "node.exe")
  Write-Host ("bundled runtime: " + [math]::Round((Get-Item (Join-Path $runtime "node.exe")).Length / 1MB) + " MB")
}

$runtimeLabel = if ($NoRuntime) { "system node" } else { "bundled node.exe" }
Set-Content -Path (Join-Path $app "VERSION.txt") -Encoding ASCII -Value @(
  "JYSHarness $version",
  ("built " + (Get-Date -Format "yyyy-MM-dd HH:mm:ss")),
  "runtime: $runtimeLabel"
)

if (-not $NoZip) {
  $zip = Join-Path $OutDir ("JYSHarness-" + $version + "-win-x64.zip")
  if (Test-Path $zip) { Remove-Item -Force $zip }
  Compress-Archive -Path $app -DestinationPath $zip -CompressionLevel Optimal
  Write-Host ("archive: " + $zip + " (" + [math]::Round((Get-Item $zip).Length / 1MB, 1) + " MB)")
}

$total = (Get-ChildItem -Recurse -File $app | Measure-Object -Property Length -Sum).Sum
Write-Host ("package: " + $app + " (" + [math]::Round($total / 1MB, 1) + " MB)")
if (-not $InstallerPayload) {
  Write-Host "run:     jysharness.cmd    (or run install-shortcut.ps1 for a desktop icon)"
}
