;-----------------------------------------------------------------------------
; install-models.nsh
;
; Installer-time AI model download + SHA-256 verification, invoked by
; electron-builder's NSIS template via the `nsis.include` hook.
;
; Strategy:
;   - Bundle a small PowerShell helper (download-models.ps1) and a default
;     manifest (model-manifest.json) into the installer via electron-builder's
;     `extraResources`. The helper does manifest fetch (or local read),
;     per-file HTTPS download, SHA-256 verification, atomic move into
;     %LOCALAPPDATA%\Alice\models, and writes the install marker.
;   - NSIS shows progress text and exits with retry/cancel UX based on the
;     helper's exit code.
;
; The macros below are wired into NSIS hooks by electron-builder:
;   !macro customInstall  - runs near the end of install; downloads models.
;   !macro customUnInstall - runs at uninstall; optionally cleans models.
;-----------------------------------------------------------------------------

!ifndef ALICE_MODEL_HELPER_NAME
  !define ALICE_MODEL_HELPER_NAME "download-models.ps1"
!endif
!ifndef ALICE_MODEL_MANIFEST_NAME
  !define ALICE_MODEL_MANIFEST_NAME "model-manifest.json"
!endif

;-----------------------------------------------------------------------------
; Run the bundled PowerShell helper to download + verify AI models.
;
; Inputs (env consumed by helper):
;   ALICE_MODEL_MANIFEST_URL  Optional override URL. If unset, the helper
;                             uses the bundled manifest (offline-friendly for
;                             corporate mirrors / CI smoke tests).
; Exit codes from helper:
;   0  success
;   2  network/download failure (offer retry)
;   3  checksum mismatch        (offer retry)
;   4  manifest invalid/missing (fatal)
;   *  other unexpected error   (fatal)
;-----------------------------------------------------------------------------
!macro AliceDownloadModels
  Push $0  ; exit code
  Push $1  ; PowerShell command line
  Push $2  ; resource dir
  Push $3  ; user choice for retry

  ; electron-builder copies extraResources into $INSTDIR\resources at install
  ; time. We rely on that for the helper + bundled manifest.
  StrCpy $2 "$INSTDIR\resources"

  alice_models_retry:
    DetailPrint "Downloading Alice AI models..."
    SetDetailsPrint both

    ; -ExecutionPolicy Bypass: required because the helper isn't signed.
    ; -NoProfile: don't load the user's PowerShell profile (faster + safer).
    ; -File: run the bundled script.
    StrCpy $1 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$2\${ALICE_MODEL_HELPER_NAME}" -ManifestFile "$2\${ALICE_MODEL_MANIFEST_NAME}"'

    ; nsExec::ExecToLog streams the helper's stdout into the NSIS details
    ; pane so the user sees "Downloading file 1/4..." progress updates.
    nsExec::ExecToLog $1
    Pop $0

    ${If} $0 = 0
      DetailPrint "AI models installed successfully."
      Goto alice_models_done
    ${ElseIf} $0 = 2
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "Could not download Alice AI models (network error).$\r$\n$\r$\nCheck your internet connection and try again." \
        IDRETRY alice_models_retry
      Goto alice_models_fatal
    ${ElseIf} $0 = 3
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "Downloaded model files failed verification (checksum mismatch).$\r$\n$\r$\nThis usually means the download was corrupted. Try again?" \
        IDRETRY alice_models_retry
      Goto alice_models_fatal
    ${ElseIf} $0 = 4
      MessageBox MB_OK|MB_ICONSTOP \
        "The Alice model manifest is missing or invalid.$\r$\n$\r$\nPlease re-download the installer."
      Goto alice_models_fatal
    ${Else}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "Unexpected error while installing Alice AI models (code $0).$\r$\n$\r$\nWould you like to try again?" \
        IDRETRY alice_models_retry
      Goto alice_models_fatal
    ${EndIf}

  alice_models_fatal:
    SetErrorLevel 1
    Abort "Alice AI model installation failed (code $0)."

  alice_models_done:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

;-----------------------------------------------------------------------------
; electron-builder NSIS hook: runs near the end of install.
;-----------------------------------------------------------------------------
!macro customInstall
  !insertmacro AliceDownloadModels
!macroend

;-----------------------------------------------------------------------------
; electron-builder NSIS hook: runs during uninstall. We deliberately keep the
; downloaded models on disk by default so a reinstall can reuse the cache;
; the helper will re-verify SHA-256 and skip already-good files.
;-----------------------------------------------------------------------------
!macro customUnInstall
  ; Intentionally left blank. To purge models on uninstall, replace with:
  ;   RMDir /r "$LOCALAPPDATA\Alice\models"
!macroend
