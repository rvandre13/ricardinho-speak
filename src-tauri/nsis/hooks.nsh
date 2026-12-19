; Hook NSIS executado automaticamente após instalar/atualizar o Ricardinho Speak.
; Remove a instalação legada do nome antigo "Open Speak" (atalhos no Menu Iniciar, Área de Trabalho,
; pasta antiga %LOCALAPPDATA%\Open Speak e entrada antiga de desinstalação) para evitar
; atalho antigo com ícone velho e loop infinito de atualização.

!macro NSIS_HOOK_POSTINSTALL
  ; Remove atalhos antigos do "Open Speak" (Menu Iniciar e Área de Trabalho)
  Delete "$SMPROGRAMS\Open Speak.lnk"
  RMDir /r "$SMPROGRAMS\Open Speak"
  Delete "$DESKTOP\Open Speak.lnk"

  ; IMPORTANTE: garante sempre o atalho no Menu Iniciar (para aparecer na busca do Windows 11,
  ; inclusive após auto-update /UPDATE) e cria o atalho na Área de Trabalho com diretório de trabalho correto.
  SetOutPath "$INSTDIR"
  CreateShortCut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
  ${IfNot} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
  ${EndIf}

  ; Remove a pasta de instalação antiga "%LOCALAPPDATA%\Open Speak" (se diferente do $INSTDIR atual)
  ${If} "$INSTDIR" != "$LOCALAPPDATA\Open Speak"
    RMDir /r "$LOCALAPPDATA\Open Speak"
  ${EndIf}

  ; Remove entrada antiga do "Open Speak" em Aplicativos Instalados (mantendo Ricardinho Speak)
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Open Speak"
  DeleteRegKey HKCU "Software\Open Speak"

  ; Atualiza o cache de ícones e a indexação do Menu Iniciar / Explorer do Windows
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$DESKTOP\${PRODUCTNAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
