#ifndef MyAppVersion
  #error "Use Build-Installer.ps1 to supply MyAppVersion"
#endif
#ifndef MyAppNumericVersion
  #define MyAppNumericVersion MyAppVersion
#endif

#define MyAppName "SpotCensor"
#define MyAppPublisher "SpotCensor"
#define MyAppExeName "SpotCensor.exe"

[Setup]
AppId={{A94E7C12-3B8D-4F55-9D1C-6B2F8E40A715}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..
OutputBaseFilename=SpotCensor_Setup_{#MyAppVersion}
SetupIconFile=..\assets\spotcensor.ico
UninstallDisplayIcon={app}\spotcensor.ico
UninstallDisplayName={#MyAppName}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=auto
VersionInfoVersion={#MyAppNumericVersion}.0
VersionInfoProductName={#MyAppName}
VersionInfoDescription=Установщик SpotCensor для Spotify

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
russian.FirstLaunch=Запустите Spotify, дождитесь загрузки и закройте его. Затем повторите установку SpotCensor.
english.FirstLaunch=Open Spotify, wait for it to load, then close it and run SpotCensor Setup again.
russian.PatchFailed=Не удалось применить патч Spicetify. Проверьте installer.log в папке SpotCensor.
english.PatchFailed=Spicetify patch failed. Check installer.log in the SpotCensor folder.
russian.CompCore=SpotCensor (служба в трее, подмена треков и .lrc)
english.CompCore=SpotCensor (tray service, uncensored audio & .lrc replacement)
russian.CompLyricsPlus=Lyrics Plus (тексты из LRCLIB / Genius)
english.CompLyricsPlus=Lyrics Plus (LRCLIB / Genius lyrics)
russian.CompLyrics404=404Lyrics (караоке-тексты и переводы)
english.CompLyrics404=404Lyrics (karaoke lyrics & translations)
russian.TaskAutoStart=Запускать SpotCensor вместе с Windows
english.TaskAutoStart=Start SpotCensor with Windows
russian.TaskDesktopIcon=Создать значок на Рабочем столе
english.TaskDesktopIcon=Create a desktop shortcut
russian.ApplyingPatchMsg=Применение патча Spicetify для Spotify...
english.ApplyingPatchMsg=Applying Spicetify patch for Spotify...
russian.LaunchSpotify=Запустить Spotify
english.LaunchSpotify=Launch Spotify
russian.MissingSpotifyPrompt=Классический десктопный клиент Spotify (%APPDATA%\Spotify\Spotify.exe) не найден. Для работы SpotCensor нужен именно клиент с сайта spotify.com (не Microsoft Store). Продолжить установку без патча Spotify?
english.MissingSpotifyPrompt=Desktop Spotify (%APPDATA%\Spotify\Spotify.exe) was not found. SpotCensor requires the standalone desktop client from spotify.com (not Microsoft Store). Continue installation anyway?
russian.RemoveDataPrompt=Удалить кэш, тексты, историю и настройки? Личные файлы Custom сохранятся.
english.RemoveDataPrompt=Remove cache, lyrics, history and settings? Personal files in Custom will be kept.

[Components]
Name: "core"; Description: "{cm:CompCore}"; Types: full compact custom; Flags: fixed
Name: "lyricsplus"; Description: "{cm:CompLyricsPlus}"; Types: full custom
Name: "lyrics404"; Description: "{cm:CompLyrics404}"; Types: full custom

[Tasks]
Name: "autostart"; Description: "{cm:TaskAutoStart}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "desktopicon"; Description: "{cm:TaskDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "..\target\release\SpotCensor.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\assets\spotcensor.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\extension\spotcensor.js"; DestDir: "{app}\extension"; Flags: ignoreversion
Source: "..\extension\spotcensor-wave.js"; DestDir: "{app}\extension"; Flags: ignoreversion
Source: "apply-patch.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "components.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "remove-patch.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "{#SpotBundle}\spicetify\*"; DestDir: "{localappdata}\spicetify"; Flags: recursesubdirs createallsubdirs onlyifdoesntexist uninsneveruninstall
Source: "{#SpotBundle}\spicetify\jsHelper\expFeatures.js"; DestDir: "{localappdata}\spicetify\jsHelper"; Flags: ignoreversion uninsneveruninstall
Source: "{#SpotBundle}\spicetify\jsHelper\homeConfig.js"; DestDir: "{localappdata}\spicetify\jsHelper"; Flags: ignoreversion uninsneveruninstall
Source: "{#SpotBundle}\404Lyrics\*"; DestDir: "{app}\optional\404Lyrics"; Flags: recursesubdirs createallsubdirs ignoreversion; Components: lyrics404

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\spotcensor.ico"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\spotcensor.ico"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "SpotCensor"; ValueData: """{app}\{#MyAppExeName}"""; Tasks: autostart; Flags: uninsdeletevalue

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
Filename: "{userappdata}\Spotify\Spotify.exe"; Description: "{cm:LaunchSpotify}"; Flags: nowait postinstall skipifsilent; Check: HasSpotifyExe

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\remove-patch.ps1"""; Flags: runhidden waituntilterminated; RunOnceId: "SpotCensorRemovePatch"

[Code]
var
  PatchFailed: Boolean;

procedure ReportFailure(MessageText: String);
begin
  Log(MessageText);
  if not WizardSilent then
    SuppressibleMsgBox(MessageText, mbError, MB_OK, IDOK);
end;

function HasSpotifyExe(): Boolean;
begin
  Result := FileExists(ExpandConstant('{userappdata}\Spotify\Spotify.exe'));
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  if not HasSpotifyExe() then
  begin
    if WizardSilent then
    begin
      Log('Desktop Spotify missing');
      Result := False;
      Exit;
    end;
    Result := SuppressibleMsgBox(
      CustomMessage('MissingSpotifyPrompt'),
      mbConfirmation,
      MB_YESNO,
      IDNO
    ) = IDYES;
  end
  else if not FileExists(ExpandConstant('{userappdata}\Spotify\prefs')) then
  begin
    Log('Spotify prefs missing');
    ReportFailure(CustomMessage('FirstLaunch'));
    Result := False;
  end;
end;

function InitializeUninstall(): Boolean;
var
  ResultCode: Integer;
begin
  Result := True;
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM SpotCensor.exe /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(300);
end;

function PrepareToInstall(var NeedsRestart: Boolean): string;
var
  ResultCode: Integer;
begin
  Result := '';
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM SpotCensor.exe /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(300);
end;

function GetPatchArgs(Param: string): string;
var
  Args: string;
begin
  Args := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\scripts\apply-patch.ps1') + '" -AppDir "' + RemoveBackslash(ExpandConstant('{app}')) + '"';
  if WizardIsComponentSelected('lyricsplus') then
    Args := Args + ' -EnableLyricsPlus';
  if WizardIsComponentSelected('lyrics404') then
    Args := Args + ' -Enable404Lyrics';
  Result := Args;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), GetPatchArgs(''), '', SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
    begin
      PatchFailed := True;
      Log('Spicetify patch failed, code ' + IntToStr(ResultCode));
      ReportFailure(CustomMessage('PatchFailed'));
    end;
  end;
end;

function GetCustomSetupExitCode(): Integer;
begin
  Result := 0;
  if PatchFailed then
    Result := 20;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  BaseDir: string;
  AppDir: string;
begin
  if (CurUninstallStep = usPostUninstall) and (not UninstallSilent) then
  begin
    if SuppressibleMsgBox(CustomMessage('RemoveDataPrompt'), mbConfirmation, MB_YESNO, IDNO) = IDYES then
    begin
      BaseDir := ExpandConstant('{localappdata}\SpotCensor');
      AppDir := ExpandConstant('{app}');
      DelTree(BaseDir + '\Tracks', True, True, True);
      DelTree(BaseDir + '\Lyrics', True, True, True);
      DelTree(BaseDir + '\Staging', True, True, True);
      DelTree(BaseDir + '\Automatic', True, True, True);
      DeleteFile(BaseDir + '\index-v1.json');
      DeleteFile(BaseDir + '\db_cache.json');
      DeleteFile(BaseDir + '\settings.json');
      DeleteFile(BaseDir + '\ipc-key');
      DeleteFile(BaseDir + '\downloaded.json');
      DeleteFile(BaseDir + '\overrides.json');
      DeleteFile(BaseDir + '\wave.json');
      DeleteFile(BaseDir + '\stats.json');
      DeleteFile(BaseDir + '\spotcensor.log');
      DeleteFile(BaseDir + '\spotcensor.log.1');
      DeleteFile(BaseDir + '\installer.log');
      DeleteFile(BaseDir + '\xpui.spa.pre-spicetify.bak');
      DeleteFile(AppDir + '\installer.log');
      DeleteFile(AppDir + '\xpui.spa.pre-spicetify.bak');
      DeleteFile(BaseDir + '\components.txt');
      DeleteFile(AppDir + '\components.txt');
      RemoveDir(BaseDir);
    end;
  end;
end;
