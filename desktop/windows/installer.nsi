Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID lzma
Name "JYSHarness"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\JYSHarness"
BrandingText "JYSHarness ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "JYSHarness"
VIAddVersionKey "FileDescription" "JYSHarness Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "JYSHarness"

!include "MUI2.nsh"
!include "x64.nsh"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\JYSHarness"
!define MUI_ICON "JYSHarness.ico"
!define MUI_UNICON "JYSHarness.ico"
!define MUI_WELCOMEPAGE_TEXT "即将为当前用户安装 JYSHarness ${VERSION}。$\r$\n$\r$\n安装包已包含 Node.js。独立桌面窗口使用 Microsoft WebView2 运行时。$\r$\n$\r$\n更新前请先关闭 JYSHarness 窗口。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\JYSHarness.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro CheckClosed
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\JYSHarness.Desktop") p.r0'
  ${If} $0 != 0
    System::Call 'kernel32::CloseHandle(p r0)'
    MessageBox MB_ICONEXCLAMATION|MB_OK "请关闭 JYSHarness 后重试。" /SD IDOK
    Abort
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "此安装包需要 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}
  !insertmacro CheckClosed
  !define WVKEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
  ReadRegStr $0 HKLM "${WVKEY}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "${WVKEY}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    MessageBox MB_YESNO|MB_ICONQUESTION "需要 Microsoft WebView2 运行时。现在打开微软官方下载页吗？安装运行时后，请重新运行本安装包。" /SD IDNO IDNO done
    ExecShell "open" "https://developer.microsoft.com/microsoft-edge/webview2/"
    done:
    Abort
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro CheckClosed
FunctionEnd

Section "JYSHarness 主程序（必选）" Main
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\JYSHarness.lnk" "$INSTDIR\JYSHarness.exe"
  WriteRegStr HKCU "${ARP}" "DisplayName" "JYSHarness"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\JYSHarness.exe"
  WriteRegStr HKCU "${ARP}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${ARP}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
SectionEnd

Section "创建桌面快捷方式" Desktop
  CreateShortcut "$DESKTOP\JYSHarness.lnk" "$INSTDIR\JYSHarness.exe"
  WriteRegDWORD HKCU "${ARP}" "DesktopShortcut" 1
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${Main} "安装程序和运行环境，并添加开始菜单快捷方式。"
  !insertmacro MUI_DESCRIPTION_TEXT ${Desktop} "从桌面双击图标打开 JYSHarness。"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  ReadRegDWORD $0 HKCU "${ARP}" "DesktopShortcut"
  ${If} $0 == 1
    Delete "$DESKTOP\JYSHarness.lnk"
  ${EndIf}
  Delete "$SMPROGRAMS\JYSHarness.lnk"
  DeleteRegKey HKCU "${ARP}"
  ; Remove only files in this build. Never recursively erase a user's folder.
  !include "${REMOVE_FILES}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
