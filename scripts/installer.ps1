# Per-user Windows x64 setup. Keep ASCII for Windows PowerShell 5.1.
$ErrorActionPreference = "Stop"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root "dist"
$tools = Join-Path $dist "installer-tools"
$windows = Join-Path $root "desktop\windows"
$version = (Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Setup requires a numeric major.minor.patch version" }
$nodeVersion = node.exe -p "process.versions.node"
if ((node.exe -p "process.arch") -ne "x64" -or [version]$nodeVersion -lt [version]"22.18.0") {
  throw "Build with Node.js x64 >= 22.18.0"
}
foreach ($dependency in @("typescript\lib\typescript.js", "quickjs-emscripten\package.json")) {
  if (-not (Test-Path -LiteralPath (Join-Path $root "node_modules\$dependency"))) {
    throw "Missing $dependency. Run npm ci before building."
  }
}

New-Item -ItemType Directory -Force -Path $tools | Out-Null
function Get-BuildAsset($name, $url) {
  $file = Join-Path $tools $name
  if (-not (Test-Path -LiteralPath $file)) {
    Write-Host "Downloading $name"
    $temp = "$file.$([guid]::NewGuid()).tmp"
    & curl.exe -fLsS --compressed --retry 2 --max-time 120 --proto "=https" --output $temp $url
    if ($LASTEXITCODE) { throw "Download failed: $url" }
    Move-Item -LiteralPath $temp -Destination $file
  }
  return $file
}
$zip = Get-BuildAsset "nsis-3.13.zip" "https://downloads.sourceforge.net/project/nsis/NSIS%203/3.13/nsis-3.13.zip"
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne "BA63DFFC4410EE89193E1CB5A41989991BD77C61068DA17E3156D136B7B0B3D8") {
  throw "NSIS checksum mismatch: $zip"
}
$sdk = Get-BuildAsset "webview2-1.0.3405.78.zip" "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3405.78/microsoft.web.webview2.1.0.3405.78.nupkg"
if ((Get-FileHash -LiteralPath $sdk).Hash -ne "D035807B2AABA871E8C014759626F566E96934E6CE6F0587056EE81D5228C373") {
  throw "WebView2 SDK checksum mismatch: $sdk"
}
$license = Get-BuildAsset "node-v$nodeVersion-LICENSE.txt" "https://raw.githubusercontent.com/nodejs/node/v$nodeVersion/LICENSE?raw=1"
if ($nodeVersion -eq '24.14.0' -and (Get-FileHash -LiteralPath $license).Hash -ne '4573185D56580DA2B890BA34A85A409257640F1C5632EADE4300137266194D18') {
  throw "Node license checksum mismatch: $license"
}
if ((Get-Content -LiteralPath $license -TotalCount 1) -notmatch "Node.js is licensed") {
  throw "Unexpected Node.js license file: $license"
}

$stage = Join-Path $dist ("setup-" + [guid]::NewGuid())
$app = Join-Path $stage "JYSHarness"
$output = Join-Path $dist "JYSHarness-$version-win-x64-Setup.exe"
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $stage)
  $web = Join-Path $stage "sdk"
  [IO.Compression.ZipFile]::ExtractToDirectory($sdk, $web)
  & (Join-Path $PSScriptRoot "package.ps1") -OutDir $stage -NoZip -InstallerPayload
  Copy-Item -LiteralPath $license -Destination (Join-Path $app "runtime\LICENSE.txt")
  foreach ($dll in @("Core", "WinForms")) {
    Copy-Item -LiteralPath "$web\lib\net462\Microsoft.Web.WebView2.$dll.dll" -Destination $app
  }
  Copy-Item -LiteralPath "$web\runtimes\win-x64\native\WebView2Loader.dll" -Destination $app
  foreach ($notice in @("LICENSE", "NOTICE")) {
    Copy-Item -LiteralPath "$web\$notice.txt" -Destination "$app\WebView2-$notice.txt"
  }
  $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  & $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
    "/reference:$app\Microsoft.Web.WebView2.Core.dll" "/reference:$app\Microsoft.Web.WebView2.WinForms.dll" `
    "/win32manifest:$windows\app.manifest" `
    "/win32icon:$windows\JYSHarness.ico" "/out:$app\JYSHarness.exe" "$windows\Launcher.cs"
  if ($LASTEXITCODE) { throw "Desktop launcher compilation failed" }

  # Remove exactly the shipped files, then prune only empty directories.
  $files = Get-ChildItem -LiteralPath $app -File -Recurse -Force
  $sizeKB = [math]::Ceiling(($files | Measure-Object Length -Sum).Sum / 1KB)
  $manifest = Join-Path $stage "remove.nsh"
  $lines = foreach ($f in $files) {
    'Delete "$INSTDIR' + $f.FullName.Substring($app.Length).Replace('$', '$$') + '"'
  }
  $lines += Get-ChildItem -LiteralPath $app -Directory -Recurse -Force | Sort-Object FullName -Descending |
    ForEach-Object { 'RMDir "$INSTDIR' + $_.FullName.Substring($app.Length).Replace('$', '$$') + '"' }
  Set-Content -LiteralPath $manifest -Value $lines -Encoding UTF8
  $compiler = Join-Path $stage "nsis-3.13\Bin\makensis.exe"
  & $compiler /V2 /INPUTCHARSET UTF8 "/DVERSION=$version" "/DPAYLOAD=$app" "/DOUTPUT=$output" `
    "/DSIZE_KB=$sizeKB" "/DREMOVE_FILES=$manifest" "$windows\installer.nsi"
  if ($LASTEXITCODE -or -not (Test-Path -LiteralPath $output)) { throw "NSIS compilation failed" }
  Write-Host "Installer: $output"
  Write-Host ("SHA256: " + (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash)
} finally {
  $resolved = (Resolve-Path -LiteralPath $stage).ProviderPath
  if ($resolved -eq $stage -and (Split-Path -Parent $resolved) -eq $dist) {
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
