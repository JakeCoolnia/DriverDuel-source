; Added to electron-builder's installer (it picks up build/installer.nsh).
;
; driverduel://test: clicking the "Test finished" notification opens this link.
; DriverDuel runs as admin, so Windows starts it through the admin prompt, and
; that copy hands the link to the open window (shared/notify.cjs). Only this
; installed copy is registered; development and test copies never are.

!macro customInstall
  WriteRegStr HKCU "Software\Classes\driverduel" "" "URL:DriverDuel"
  WriteRegStr HKCU "Software\Classes\driverduel" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\driverduel\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\driverduel\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  ; An update also runs the old uninstaller first; the new install writes it again.
  DeleteRegKey HKCU "Software\Classes\driverduel"
!macroend
