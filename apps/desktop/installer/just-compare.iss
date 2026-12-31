; Per-user installer for Just Compare. Build it with:
;   ISCC /DAppVersion=X.Y.Z /DSourceDir=<portable package folder> just-compare.iss
#ifndef AppVersion
  #error Pass /DAppVersion=X.Y.Z
#endif
#ifndef SourceDir
  #error Pass /DSourceDir=<folder created by npm run package:windows>
#endif
#ifndef OutputDir
  #define OutputDir "..\..\..\artifacts\windows\installer"
#endif

#define AppName "Just Compare"
#define AppExe "Just Compare.exe"

[Setup]
AppId={{B650AFEB-7DF3-4859-BCCB-71845CB57FAF}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=The Maven Lab
AppPublisherURL=https://just-compare.themavenlab.org
AppSupportURL=https://github.com/themavenlab/just-compare/issues
VersionInfoVersion={#AppVersion}
DefaultDirName={autopf}\{#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
OutputDir={#OutputDir}
OutputBaseFilename=just-compare-{#AppVersion}-windows-x64-setup
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
ChangesEnvironment=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "cli"; Description: "Add the &compare command to PATH"; GroupDescription: "Command line:"
Name: "explorer"; Description: "Add Just Compare to the Explorer right-click &menu"; GroupDescription: "Explorer integration:"
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Shortcuts:"; Flags: unchecked

[Files]
; The Explorer shell DLL is only usable from the MSIX package; the classic menu is managed by the app.
Source: "{#SourceDir}\*"; DestDir: "{app}"; Excludes: "JustCompareShell.dll,README.txt"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
; The app owns its per-user Explorer keys, so it registers them.
Filename: "{app}\{#AppExe}"; Parameters: "--register-shell"; StatusMsg: "Adding the Explorer menu..."; Tasks: explorer; Flags: runhidden waituntilterminated
Filename: "{app}\{#AppExe}"; Description: "Launch {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; The app owns its per-user Explorer keys, so it removes them before the files are deleted.
Filename: "{app}\{#AppExe}"; Parameters: "--unregister-shell"; RunOnceId: "UnregisterExplorerIntegration"; Flags: runhidden

[Code]
const
  EnvironmentKey = 'Environment';
  WebView2ClientKey = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function WebView2Installed: Boolean;
var
  Version: string;
begin
  Result :=
    (RegQueryStringValue(HKLM32, WebView2ClientKey, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0')) or
    (RegQueryStringValue(HKCU, WebView2ClientKey, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'));
end;

function InitializeSetup: Boolean;
begin
  Result := True;
  if not WizardSilent and not WebView2Installed then
    MsgBox('Just Compare needs the Microsoft Edge WebView2 Runtime, which is included with Windows 11 and Microsoft Edge.' + #13#10#13#10 +
      'If the app does not start after installing, install the runtime from https://developer.microsoft.com/microsoft-edge/webview2/.',
      mbInformation, MB_OK);
end;

procedure AddToUserPath(Directory: string);
var
  Paths: string;
begin
  if not RegQueryStringValue(HKCU, EnvironmentKey, 'Path', Paths) then
    Paths := '';
  if Pos(';' + Lowercase(Directory) + ';', ';' + Lowercase(Paths) + ';') > 0 then
    Exit;
  if (Paths <> '') and (Paths[Length(Paths)] <> ';') then
    Paths := Paths + ';';
  RegWriteExpandStringValue(HKCU, EnvironmentKey, 'Path', Paths + Directory);
end;

procedure RemoveFromUserPath(Directory: string);
var
  Paths: string;
  Position: Integer;
begin
  if not RegQueryStringValue(HKCU, EnvironmentKey, 'Path', Paths) then
    Exit;
  Paths := ';' + Paths + ';';
  Position := Pos(';' + Lowercase(Directory) + ';', Lowercase(Paths));
  if Position = 0 then
    Exit;
  Delete(Paths, Position, Length(Directory) + 1);
  while (Paths <> '') and (Paths[1] = ';') do
    Delete(Paths, 1, 1);
  while (Paths <> '') and (Paths[Length(Paths)] = ';') do
    Delete(Paths, Length(Paths), 1);
  RegWriteExpandStringValue(HKCU, EnvironmentKey, 'Path', Paths);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('cli') then
  begin
    AddToUserPath(ExpandConstant('{app}'));
    // compare.exe locates the desktop application through this variable.
    RegWriteStringValue(HKCU, EnvironmentKey, 'COMPARE_DESKTOP', ExpandConstant('{app}\{#AppExe}'));
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Current: string;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    RemoveFromUserPath(ExpandConstant('{app}'));
    if RegQueryStringValue(HKCU, EnvironmentKey, 'COMPARE_DESKTOP', Current) and
       (CompareText(Current, ExpandConstant('{app}\{#AppExe}')) = 0) then
      RegDeleteValue(HKCU, EnvironmentKey, 'COMPARE_DESKTOP');
  end;
end;
