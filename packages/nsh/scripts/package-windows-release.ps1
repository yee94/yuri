param(
  [Parameter(Mandatory=$true)][string]$StageDir,
  [Parameter(Mandatory=$true)][string]$Version,
  [Parameter(Mandatory=$true)][string]$OutDir,
  [string]$BundleName = "Yuri"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $StageDir)) {
  throw "Stage directory not found: $StageDir"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$ResolvedStage = (Resolve-Path $StageDir).Path
$ResolvedOut = (Resolve-Path $OutDir).Path
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$IconPath = Join-Path $PSScriptRoot "windows-installer.ico"
$ExePath = Join-Path $ResolvedOut "Yuri-$Version-win-x64.exe"
$ArchivePath = Join-Path $ResolvedOut "Yuri-$Version-win-x64.zip"
if (Test-Path $ExePath) { Remove-Item -Force $ExePath }

$MakensisCmd = Get-Command makensis -ErrorAction SilentlyContinue
if ($MakensisCmd) {
  $MakensisExe = $MakensisCmd.Source
} elseif (Test-Path "C:\Program Files (x86)\NSIS\makensis.exe") {
  $MakensisExe = "C:\Program Files (x86)\NSIS\makensis.exe"
} else {
  throw "makensis.exe not found; install NSIS or add it to PATH."
}

$NsiPath = Join-Path $env:RUNNER_TEMP "yuri-nsh-installer.nsi"
if (-not $env:RUNNER_TEMP) {
  $NsiPath = Join-Path ([System.IO.Path]::GetTempPath()) "yuri-nsh-installer.nsi"
}

$IconDirective = ""
if (Test-Path $IconPath) {
  $IconDirective = "Icon `"$IconPath`"`r`nUninstallIcon `"$IconPath`""
}

$UninstallerDir = Join-Path ([System.IO.Path]::GetTempPath()) ("yuri-uninstaller-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $UninstallerDir | Out-Null
$UninstallerPath = Join-Path $UninstallerDir "Uninstall.exe"

$NsiContent = @"
Unicode true
!uninstfinalize 'cmd.exe /D /C copy /Y "%1" "$UninstallerPath"' = 0
Name "Yuri $Version"
OutFile "$ExePath"
InstallDir "`$LOCALAPPDATA\Programs\Yuri"
RequestExecutionLevel user
SetCompressor /SOLID lzma
$IconDirective

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "Install"
  SetOutPath "`$INSTDIR"
  File /r "$ResolvedStage\*"
  WriteUninstaller "`$INSTDIR\Uninstall.exe"

  CreateDirectory "`$SMPROGRAMS\Yuri"
  CreateShortcut "`$SMPROGRAMS\Yuri\Yuri.lnk" "`$INSTDIR\$BundleName.exe"
  CreateShortcut "`$SMPROGRAMS\Yuri\Uninstall Yuri.lnk" "`$INSTDIR\Uninstall.exe"
  CreateShortcut "`$DESKTOP\Yuri.lnk" "`$INSTDIR\$BundleName.exe"

  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuri" "DisplayName" "Yuri"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuri" "DisplayVersion" "$Version"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuri" "Publisher" "Yuri"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuri" "UninstallString" '"`$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuri" "InstallLocation" "`$INSTDIR"
SectionEnd

Section "Uninstall"
  Delete "`$DESKTOP\Yuri.lnk"
  RMDir /r "`$SMPROGRAMS\Yuri"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuri"
  RMDir /r "`$INSTDIR"
SectionEnd
"@

try {
  Set-Content -Path $NsiPath -Value $NsiContent -Encoding UTF8
  & $MakensisExe "/V2" $NsiPath
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $UninstallerPath)) {
    throw "makensis failed to generate the installer and standalone uninstaller (exit $LASTEXITCODE)"
  }
  $ArchiveStage = Join-Path $UninstallerDir "Yuri"
  Copy-Item -LiteralPath $ResolvedStage -Destination $ArchiveStage -Recurse
  Copy-Item -LiteralPath $UninstallerPath -Destination $ArchiveStage
  Compress-Archive -LiteralPath $ArchiveStage -DestinationPath $ArchivePath -Force
} finally {
  Remove-Item -LiteralPath $UninstallerDir -Recurse -Force
}

if (-not (Test-Path $ExePath)) {
  throw "Expected installer not produced: $ExePath"
}

& node (Join-Path $PSScriptRoot "write-installer-feed.mjs") $ResolvedOut $Version win32 x64
if ($LASTEXITCODE -ne 0) {
  throw "write-installer-feed.mjs failed with exit code $LASTEXITCODE"
}

Get-ChildItem $ResolvedOut | Format-Table Name, Length
