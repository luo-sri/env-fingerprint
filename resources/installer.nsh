; installer.nsh — 安装/卸载体验增强（v2.6）
; 需求1/5/6/12：
;   1) 安装/卸载均以当前用户权限运行（package.json: allowElevation=false + packElevateHelper=false + asInvoker），不触发管理员提权 UAC；
;   2) 升级/重装/覆盖安装前只读备份本应用各历史版本的个人配置（仅 JSON 配置与订阅 YAML，不复制庞大的浏览器缓存），
;      安装后合并恢复，防止旧版卸载器在升级时误删配置；
;   3) 清理当前用户与公共桌面/开始菜单里本应用历史名称的失效快捷方式，并刷新指向本次安装目录的快捷方式；
;   4) 卸载时提供选择页：默认"仅卸载应用，保留个人数据"，也可选"删除全部个人数据"；仅触碰本应用自己的目录。

!include nsDialogs.nsh
!include FileFunc.nsh
!include LogicLib.nsh

!ifdef BUILD_UNINSTALLER
  Var MirageDeleteData
  Var MirageRadioKeep
  Var MirageRadioDelete
!endif
!ifndef BUILD_UNINSTALLER
  Var MirageBackupDir
!endif

; 安装初始化（在任何页面 / 旧版卸载器执行之前备份配置）
!macro customInit
  StrCpy $MirageBackupDir "$TEMP\mirage-install-backup-$PID"
  RMDir /r "$MirageBackupDir"
  CreateDirectory "$MirageBackupDir\cur"
  CreateDirectory "$MirageBackupDir\legacy"
  CreateDirectory "$MirageBackupDir\old"
  CreateDirectory "$MirageBackupDir\cur-core"
  CreateDirectory "$MirageBackupDir\legacy-core"

  ${If} ${FileExists} "$APPDATA\指纹环境浏览器\mirage-data\*.json*"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$APPDATA\指纹环境浏览器\mirage-data\*.json*" "$MirageBackupDir\cur\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$APPDATA\指纹环境浏览器\mirage-data\proxy-core\subscription.yaml"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$APPDATA\指纹环境浏览器\mirage-data\proxy-core\subscription.yaml" "$MirageBackupDir\cur-core\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$APPDATA\浏览器环境指纹插件\mirage-data\*.json*"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$APPDATA\浏览器环境指纹插件\mirage-data\*.json*" "$MirageBackupDir\legacy\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$APPDATA\浏览器环境指纹插件\mirage-data\proxy-core\subscription.yaml"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$APPDATA\浏览器环境指纹插件\mirage-data\proxy-core\subscription.yaml" "$MirageBackupDir\legacy-core\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$APPDATA\MirageBrowser\mirage-data\*.json*"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$APPDATA\MirageBrowser\mirage-data\*.json*" "$MirageBackupDir\old\" >nul'
  ${EndIf}
!macroend

; 卸载初始化：解析静默/应用内卸载传入的参数
!macro customUnInit
  StrCpy $MirageDeleteData "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/DELETEUSERDATA" $R1
  ${IfNot} ${Errors}
    StrCpy $MirageDeleteData "1"
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/KEEPUSERDATA" $R1
  ${IfNot} ${Errors}
    StrCpy $MirageDeleteData "0"
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    StrCpy $MirageDeleteData "1"
  ${EndIf}
!macroend

; 清理某目录下旧品牌名快捷方式
!macro MirageDeleteLegacyLnksIn DIR
  FindFirst $0 $1 "${DIR}\浏览器环境指纹插件*.lnk"
  ${Do}
    ${If} $1 == ""
      ${ExitDo}
    ${EndIf}
    Delete "${DIR}\$1"
    FindNext $0 $1
  ${Loop}
  FindClose $0
!macroend

; 安装完成：清理旧快捷方式、恢复个人配置备份、确保快捷方式指向新目录
!macro customInstall
  SetShellVarContext current
  !insertmacro MirageDeleteLegacyLnksIn "$DESKTOP"
  !insertmacro MirageDeleteLegacyLnksIn "$SMPROGRAMS"
  RMDir /r "$SMPROGRAMS\浏览器环境指纹插件"

  SetShellVarContext all
  !insertmacro MirageDeleteLegacyLnksIn "$DESKTOP"
  !insertmacro MirageDeleteLegacyLnksIn "$SMPROGRAMS"

  SetShellVarContext current
  Delete "$DESKTOP\指纹环境浏览器.lnk"
  CreateShortcut "$DESKTOP\指纹环境浏览器.lnk" "$INSTDIR\指纹环境浏览器.exe" "" "$INSTDIR\指纹环境浏览器.exe" 0
  CreateShortcut "$SMPROGRAMS\指纹环境浏览器.lnk" "$INSTDIR\指纹环境浏览器.exe" "" "$INSTDIR\指纹环境浏览器.exe" 0
  ; 写入 AppUserModelID：与主进程 app.setAppUserModelId 及 electron-builder appId 一致，
  ; 否则重建的快捷方式会丢失 AUMID，任务栏/开始菜单可能回退为默认占位图标
  WinShell::SetLnkAUMI "$DESKTOP\指纹环境浏览器.lnk" "${APP_ID}"
  WinShell::SetLnkAUMI "$SMPROGRAMS\指纹环境浏览器.lnk" "${APP_ID}"

  CreateDirectory "$APPDATA\指纹环境浏览器\mirage-data\proxy-core"
  CreateDirectory "$APPDATA\浏览器环境指纹插件\mirage-data\proxy-core"
  ${If} ${FileExists} "$MirageBackupDir\cur\*.json*"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$MirageBackupDir\cur\*.json*" "$APPDATA\指纹环境浏览器\mirage-data\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$MirageBackupDir\legacy\*.json*"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$MirageBackupDir\legacy\*.json*" "$APPDATA\浏览器环境指纹插件\mirage-data\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$MirageBackupDir\old\*.json*"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$MirageBackupDir\old\*.json*" "$APPDATA\MirageBrowser\mirage-data\" >nul'
  ${EndIf}
  ${If} ${FileExists} "$MirageBackupDir\cur-core\subscription.yaml"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$MirageBackupDir\cur-core\subscription.yaml" "$APPDATA\指纹环境浏览器\mirage-data\proxy-core\subscription.yaml" >nul'
  ${EndIf}
  ${If} ${FileExists} "$MirageBackupDir\legacy-core\subscription.yaml"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c copy /Y "$MirageBackupDir\legacy-core\subscription.yaml" "$APPDATA\浏览器环境指纹插件\mirage-data\proxy-core\subscription.yaml" >nul'
  ${EndIf}
  RMDir /r "$MirageBackupDir"
  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
!macroend

; 卸载欢迎页替换为"个人数据如何处理"选择页
!macro customUnWelcomePage
  UninstPage custom un.MirageDataPage un.MirageDataPageLeave
!macroend

!ifdef BUILD_UNINSTALLER
Function un.MirageDataPage
  !ifmacrodef MUI_HEADER_TEXT
    !insertmacro MUI_HEADER_TEXT "卸载 指纹环境浏览器" "请选择如何处理本应用的个人数据"
  !endif
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 34u "卸载将移除应用本体与快捷方式。你的环境配置、指纹、订阅、代理池等个人数据可自行选择保留或删除："
  Pop $0

  ${NSD_CreateRadioButton} 0 40u 100% 14u "仅卸载应用，保留个人数据（推荐，下次安装可继续使用）"
  Pop $MirageRadioKeep
  ${NSD_CreateRadioButton} 0 60u 100% 14u "同时删除全部个人数据（环境、指纹、订阅、代理池、设置，不可恢复）"
  Pop $MirageRadioDelete

  ${If} $MirageDeleteData == "1"
    ${NSD_Check} $MirageRadioDelete
  ${Else}
    ${NSD_Check} $MirageRadioKeep
  ${EndIf}

  ${NSD_CreateLabel} 0 84u 100% 26u "说明：个人数据位于当前用户的 AppData 目录，仅本应用自己的目录会被清理，不会影响系统或其他软件。"
  Pop $0

  nsDialogs::Show
FunctionEnd

Function un.MirageDataPageLeave
  ${NSD_GetState} $MirageRadioDelete $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $MirageDeleteData "1"
  ${Else}
    StrCpy $MirageDeleteData "0"
  ${EndIf}
FunctionEnd
!endif

; 只有用户明确选择"删除全部个人数据"时才清理本应用自己的数据目录
!macro customUnInstall
  ; 卸载总是清理常驻图标守护的开机自启与后台进程（不受是否保留个人数据影响，避免卸载后残留后台孤儿进程）
  SetShellVarContext current
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "MirageEnvIconGuard"
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM mirage-env-icon-guard.exe /F'
  ${If} $MirageDeleteData == "1"
    SetShellVarContext current
    RMDir /r "$APPDATA\指纹环境浏览器"
    RMDir /r "$APPDATA\浏览器环境指纹插件"
    RMDir /r "$APPDATA\MirageBrowser\mirage-data"
    RMDir /r "$APPDATA\browser-env-fingerprint-plugin"
    RMDir /r "$LOCALAPPDATA\指纹环境浏览器\mirage-data"
  ${EndIf}
!macroend
