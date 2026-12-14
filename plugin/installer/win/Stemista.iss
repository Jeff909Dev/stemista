; The Windows installer (Inno Setup 6). build-installer.mjs stages everything it installs in one folder and runs:
;   ISCC /DAppName=<name> /DAppVersion=<version> /DBuildNumber=<n> /DStage=<staging folder> /DOutputDir=<dist>
;        /DVCMajor=14 /DVCMinor=<m> /DVCBuild=<b> Stemista.iss
;
; Machine-wide, as an administrator: the VST3 in C:\Program Files\Common Files\VST3, and in C:\Program Files\Stemista
; the Standalone (with WebView2Loader.dll and its web UI), the engine's payload (its source, stemista-render.exe and
; the pinned uv), the Ableton bridge and the scripts below. Then, as the user who started Setup (not elevated): the
; engine's Python environment and engine.json in that user's AppData\Local\Stemista (install-engine.ps1, and when
; PowerShell could not run it, an engine.json that says so) and a copy of the bridge in each of that user's Ableton
; User Libraries (install-bridge.ps1). Before it copies a file, Setup stops every running engine (stop-engine.ps1),
; so no .pyd or DLL stays locked, and Restart Manager offers to close a DAW that has the VST3 loaded. Uninstalling removes what is in Program Files and the VST3, and keeps each user's
; data: songs, the engine's environment, settings and models, and the bridge in the User Library.
; This file stays ASCII, so ISCC reads it the same in any code page.

; The visible name, from shared/product.json. The engine's folders (AppData\Local\Stemista, StemistaBridge) keep
; the internal id, as on macOS.
#ifndef AppName
  #define AppName "Stemista"
#endif
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef BuildNumber
  #define BuildNumber "0"
#endif
#ifndef Stage
  #error Stage is the staging folder build-installer.mjs prepares: pass /DStage=<folder>
#endif
#ifndef OutputDir
  #define OutputDir "..\..\..\dist"
#endif
#ifndef VCMajor
  #error VCMajor, VCMinor and VCBuild are the bundled vc_redist.x64.exe's version: pass /DVCMajor=14 /DVCMinor=.. /DVCBuild=..
#endif

[Setup]
AppId={{55BBE9E2-8FEC-42F6-8A9A-23CCCF5FAA17}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=Stepista
AppPublisherURL=https://github.com/Jeff909Dev/stemista
AppSupportURL=https://github.com/Jeff909Dev/stemista/issues
AppUpdatesURL=https://github.com/Jeff909Dev/stemista/releases
VersionInfoVersion={#AppVersion}.{#BuildNumber}
VersionInfoProductVersion={#AppVersion}
DefaultDirName={autopf}\{#AppName}
; The scripts, SECURITY.md and the README name C:\Program Files\Stemista, and nothing in it needs another drive: the
; engine's environment and the models live in each user's AppData.
DisableDirPage=yes
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir={#OutputDir}
OutputBaseFilename={#AppName}-{#AppVersion}-Windows
Compression=lzma2/max
SolidCompression=yes
; Windows 10 2004 (19041) and later: 22H2 is 19045. x64 only: there is no ARM64 build.
MinVersion=10.0.19041
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
PrivilegesRequired=admin
WizardStyle=modern
InfoBeforeFile={#Stage}\before.txt
InfoAfterFile={#Stage}\after.txt
; Restart Manager: a DAW with the VST3 loaded holds Stemista.vst3 (a DLL), which the default filter leaves out.
CloseApplications=yes
CloseApplicationsFilter=*.exe,*.dll,*.vst3
RestartApplications=no
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\{#AppName}.exe
SetupLogging=yes

[Types]
Name: "full"; Description: "Everything"
Name: "custom"; Description: "Choose"; Flags: iscustom

[Components]
Name: "vst3"; Description: "VST3 plug-in (Ableton Live and other VST3 hosts)"; Types: full custom; Flags: fixed
Name: "engine"; Description: "Engine (downloads and splits songs; sets up its Python environment)"; Types: full custom; Flags: fixed
Name: "app"; Description: "Standalone app"; Types: full
Name: "bridge"; Description: "Ableton bridge (lets SEND TO LIVE make tracks in Live)"; Types: full

[InstallDelete]
; What an older version left must not mix with the new one: a module dropped upstream would still load.
Type: filesandordirs; Name: "{commoncf64}\VST3\{#AppName}.vst3"
Type: filesandordirs; Name: "{app}\engine"
Type: filesandordirs; Name: "{app}\StemistaBridge"
Type: filesandordirs; Name: "{app}\webapp"
Type: filesandordirs; Name: "{app}\scripts"

[Files]
Source: "{#Stage}\VST3\{#AppName}.vst3\*"; DestDir: "{commoncf64}\VST3\{#AppName}.vst3"; Components: vst3; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\Standalone\{#AppName}.exe"; DestDir: "{app}"; Components: app; Flags: ignoreversion
Source: "{#Stage}\Standalone\WebView2Loader.dll"; DestDir: "{app}"; Components: app; Flags: ignoreversion
Source: "{#Stage}\Standalone\webapp\*"; DestDir: "{app}\webapp"; Components: app; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\engine\*"; DestDir: "{app}\engine"; Components: engine; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\StemistaBridge\*"; DestDir: "{app}\StemistaBridge"; Components: bridge; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\scripts\*.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "{#Stage}\LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion
; PrepareToInstall runs this copy before any file is installed.
Source: "{#Stage}\scripts\stop-engine.ps1"; Flags: dontcopy
Source: "{#Stage}\vc_redist.x64.exe"; DestDir: "{tmp}"; Components: engine; Flags: deleteafterinstall

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppName}.exe"; Components: app

[Run]
; PyTorch and onnxruntime need the Microsoft Visual C++ runtime, which a clean Windows lacks. The plug-in and
; stemista-render link it statically.
Filename: "{tmp}\vc_redist.x64.exe"; Parameters: "/install /quiet /norestart"; StatusMsg: "Installing the Microsoft Visual C++ runtime..."; Components: engine; Check: VCRuntimeMissing; Flags: waituntilterminated
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\scripts\install-engine.ps1"" -Engine ""{app}\engine"""; StatusMsg: "Setting up the engine: it downloads about 400 MB, or about 2.9 GB with an NVIDIA graphics card. This can take several minutes..."; Components: engine; Flags: runasoriginaluser runhidden waituntilterminated
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\scripts\install-bridge.ps1"" -Bridge ""{app}\StemistaBridge"""; StatusMsg: "Copying the Ableton bridge into your User Library..."; Components: bridge; Flags: runasoriginaluser runhidden waituntilterminated
; install-engine.ps1 always leaves an engine.json: one that works, or one whose `error` says why. With none after it,
; the script never ran or stopped early, as when a Group Policy turns PowerShell scripts off (that wins over
; -ExecutionPolicy Bypass). Then cmd.exe, as the same user and without PowerShell, leaves the reason for the plug-in.
#define NoScript "Stemista's engine is not set up: the installer could not run its PowerShell script, which a policy on this PC may block. Ask whoever manages this PC to allow PowerShell scripts, then run the Stemista installer again."
Filename: "{cmd}"; Parameters: "/d /c if not exist ""%USERPROFILE%\AppData\Local\Stemista"" mkdir ""%USERPROFILE%\AppData\Local\Stemista"" & if not exist ""%USERPROFILE%\AppData\Local\Stemista\engine.json"" echo {{""error"": ""{#NoScript}""}>""%USERPROFILE%\AppData\Local\Stemista\engine.json"""; Components: engine; Flags: runasoriginaluser runhidden waituntilterminated

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\scripts\stop-engine.ps1"""; RunOnceId: "StopEngine"; Flags: runhidden waituntilterminated

[UninstallDelete]
; Python may have written bytecode next to the engine's source, which Setup did not install.
Type: filesandordirs; Name: "{app}\engine"
Type: filesandordirs; Name: "{app}\StemistaBridge"
Type: filesandordirs; Name: "{app}\webapp"
Type: filesandordirs; Name: "{app}\scripts"
Type: filesandordirs; Name: "{commoncf64}\VST3\{#AppName}.vst3"
Type: dirifempty; Name: "{app}"

[Code]
const
  VCKey = 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64';

// The x64 runtime's version, from either registry view (its bootstrapper is a 32-bit program), or False.
function VCRuntimeVersion(RootKey: Integer; var Major, Minor, Bld: Cardinal): Boolean;
var
  Installed: Cardinal;
begin
  Result := RegQueryDWordValue(RootKey, VCKey, 'Installed', Installed) and (Installed = 1) and
    RegQueryDWordValue(RootKey, VCKey, 'Major', Major) and
    RegQueryDWordValue(RootKey, VCKey, 'Minor', Minor) and
    RegQueryDWordValue(RootKey, VCKey, 'Bld', Bld);
end;

function AtLeastBundled(Major, Minor, Bld: Cardinal): Boolean;
begin
  Result := (Major > {#VCMajor}) or
    ((Major = {#VCMajor}) and ((Minor > {#VCMinor}) or ((Minor = {#VCMinor}) and (Bld >= {#VCBuild}))));
end;

function VCRuntimeMissing: Boolean;
var
  Major, Minor, Bld: Cardinal;
begin
  Result := True;
  if VCRuntimeVersion(HKLM64, Major, Minor, Bld) and AtLeastBundled(Major, Minor, Bld) then
    Result := False
  else if VCRuntimeVersion(HKLM32, Major, Minor, Bld) and AtLeastBundled(Major, Minor, Bld) then
    Result := False;
  if Result then
    Log('Visual C++ runtime: missing or older than {#VCMajor}.{#VCMinor}.{#VCBuild}, installing it')
  else
    Log('Visual C++ runtime: ' + IntToStr(Major) + '.' + IntToStr(Minor) + '.' + IntToStr(Bld) + ' is installed');
end;

// Every running engine stops before Setup copies a file: its Python holds the environment's .pyd files open.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Script: String;
begin
  Result := '';
  ExtractTemporaryFile('stop-engine.ps1');
  Script := ExpandConstant('{tmp}\stop-engine.ps1');
  if Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + Script + '"',
      '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Log('stop-engine.ps1 exited with ' + IntToStr(Code))
  else
    Log('stop-engine.ps1 did not run: ' + SysErrorMessage(Code));
end;
