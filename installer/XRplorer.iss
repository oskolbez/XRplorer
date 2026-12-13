; XRplorer installer (Inno Setup 6)
; Build outputs (Setup exe + portable zip) land in ..\dist.
; Stage the binaries first (see build.ps1): stage\rx-app.exe,
; stage\rx-mcp.exe, stage\WebView2Loader.dll, stage\download-ffmpeg.ps1.

#define MyAppName "XRplorer"
#define MyAppVersion "0.1.0"
#define MyAppExeName "rx-app.exe"

[Setup]
AppId={{9F3C2A7E-5B4D-4E8F-A1C2-7D6E5F4A3B2C}
AppName=XRplorer
AppVersion=0.1.0
AppPublisher=XRplorer
DefaultDirName={localappdata}\Programs\XRplorer
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=XRplorer-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\crates\rx-app\assets\rx.ico
UninstallDisplayIcon={app}\rx-app.exe

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "Создать ярлык на рабочем столе"; GroupDescription: "Дополнительно:"

[Files]
Source: "stage\rx-app.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "stage\rx-mcp.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "stage\WebView2Loader.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "stage\download-ffmpeg.ps1"; DestDir: "{tmp}"; Flags: deleteafterinstall

[Icons]
Name: "{autoprograms}\XRplorer"; Filename: "{app}\rx-app.exe"; WorkingDir: "{app}"; Comment: "XRplorer — файловый менеджер"
Name: "{autodesktop}\XRplorer"; Filename: "{app}\rx-app.exe"; WorkingDir: "{app}"; Comment: "XRplorer — файловый менеджер"; Tasks: desktopicon

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{tmp}\download-ffmpeg.ps1"" -DestDir ""{app}"" -TmpDir ""{tmp}"""; Description: "Скачать ffmpeg для предпросмотра видео (MKV/AVI/TS)"; Flags: runhidden waituntilterminated postinstall skipifsilent; Check: ShouldDownloadFfmpeg

[UninstallDelete]
Type: files; Name: "{app}\ffmpeg.exe"
Type: filesandordirs; Name: "{app}\rx-app.exe.WebView2"

[Code]
var FfmpegPage: TInputOptionWizardPage;

procedure InitializeWizard;
begin
  FfmpegPage := CreateInputOptionPage(wpSelectDir,
    'Дополнительные компоненты',
    'Необязательные дополнения для XRplorer.',
    'Выберите, что установить дополнительно:',
    True, False);
  FfmpegPage.Add('Скачать ffmpeg (предпросмотр видео MKV/AVI/TS)');
  FfmpegPage.Values[0] := True;
end;

function ShouldDownloadFfmpeg: Boolean;
begin
  Result := Assigned(FfmpegPage) and FfmpegPage.Values[0];
end;
