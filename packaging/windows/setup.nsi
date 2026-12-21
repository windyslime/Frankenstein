Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID zlib
!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"

!define APP "Frankenstein Beta"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FrankensteinBeta"
Name "${APP}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${APP}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "弗兰肯斯坦内测版安装向导"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Frankenstein"

!define MUI_ICON "${ASSETS}/app.ico"
!define MUI_UNICON "${ASSETS}/app.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${ASSETS}/panel.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${ASSETS}/panel.bmp"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "欢迎安装弗兰肯斯坦$\r$\n内测版 ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "在同一个项目里，由多个角色分工协作。$\r$\n$\r$\n本程序仅为当前用户安装，包含本地引擎。更新前请先退出正在运行的内测版。$\r$\n$\r$\n本版仅使用本机 WorkBuddy 的 HY4 Flash 免费版。安装包不含账号和密钥，可以先跳过配置。"
!insertmacro MUI_PAGE_WELCOME
!define MUI_COMPONENTSPAGE_SMALLDESC
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "已安装弗兰肯斯坦"
!define MUI_FINISHPAGE_TEXT "从开始菜单打开 Frankenstein Beta，在“添加服务商”中选择 WorkBuddy 网关，填入本机 /v1 地址，保存后设置密钥并同步模型。$\r$\n$\r$\n建议先用测试项目试运行。无法核对免费条件时，应用会停止新请求。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP}.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 Frankenstein Beta"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除应用和快捷方式，保留当前用户的配置、密钥、会话和项目。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${IsNativeAMD64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "此版本需要 Windows 10 或更高版本的 x64 电脑。"
    Abort
  ${EndIf}
  SetRegView 64
FunctionEnd

Section "应用和本地引擎" Core
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "${APPDIR}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${APP}.exe"
  WriteRegStr HKCU "${REGKEY}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REGKEY}" "DisplayIcon" "$INSTDIR\${APP}.exe"
  WriteRegStr HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1
SectionEnd

Section /o "创建桌面快捷方式" Shortcut
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\${APP}.exe"
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${Core} "将安装到 $INSTDIR，并在开始菜单中创建快捷方式。"
  !insertmacro MUI_DESCRIPTION_TEXT ${Shortcut} "在当前用户的桌面创建快捷方式。"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  SetRegView 64
  Delete "$INSTDIR\${APP}.exe"
  IfFileExists "$INSTDIR\${APP}.exe" 0 +3
    MessageBox MB_OK|MB_ICONSTOP "请退出弗兰肯斯坦后重试。"
    Abort
  !include "${ASSETS}/remove-files.nsh"
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  DeleteRegKey HKCU "${REGKEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
