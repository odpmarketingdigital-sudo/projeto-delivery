; Instalador Inno Setup 6 do iPepper Print Agent (Windows x64).
; Gere o .exe antes com: node agent-windows/build.cjs
; Compile com: node agent-windows/build.cjs --installer (ou ISCC.exe este arquivo).

#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif

#define MyAppName "iPepper Print Agent"
#define MyAppPublisher "iPepper"
#define MyAppExeName "iPepperPrintAgent.exe"
#define MyAppDataDirName "iPepperPrintAgent"
#define MyRunKey "Software\Microsoft\Windows\CurrentVersion\Run"

[Setup]
AppId={{7B9C0E63-2F1A-4A58-9C67-3D2B6A1E5F84}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\{#MyAppDataDirName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=iPepperPrintAgentSetup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
SetupLogging=yes
CloseApplications=no
UninstallDisplayName={#MyAppName}

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Files]
Source: "..\dist\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "start-hidden.vbs"; DestDir: "{app}"; Flags: ignoreversion

[Dirs]
Name: "{userappdata}\{#MyAppDataDirName}"

[Icons]
Name: "{userprograms}\{#MyAppName}\Configurar iPepper Print Agent"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--setup"; Comment: "Informe/altera a URL do sistema e o token da loja"
Name: "{userprograms}\{#MyAppName}\Iniciar iPepper Print Agent agora"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-hidden.vbs"""; Comment: "Inicia o agente em segundo plano"
Name: "{userprograms}\{#MyAppName}\Abrir pasta de configuração e logs"; Filename: "{userappdata}\{#MyAppDataDirName}"; Comment: "config.json, agent-state.json e agent.log"

[Registry]
Root: HKCU; Subkey: "{#MyRunKey}"; ValueType: string; ValueName: "iPepperPrintAgent"; ValueData: """{sys}\wscript.exe"" ""{app}\start-hidden.vbs"""; Flags: uninsdeletevalue

[UninstallDelete]
Type: filesandordirs; Name: "{userappdata}\{#MyAppDataDirName}"

[Code]
var
  ConfigPage: TInputQueryWizardPage;

procedure InitializeWizard;
var
  UrlParam, TokenParam: string;
begin
  ConfigPage := CreateInputQueryPage(
    wpSelectTasks,
    'Configuração do agente',
    'Informe a URL do sistema e o token da loja',
    'Copie o token em Painel > Configurações > Impressão & Agente Local. ' +
    'O agente usa apenas esse token para consultar/confirmar os jobs no servidor ' +
    '(o PC da loja não recebe chave do Supabase).'
  );
  ConfigPage.Add('URL do sistema (ex.: https://seu-dominio.com.br):', False);
  ConfigPage.Add('Token do agente (ipra_...):', True);
  UrlParam := ExpandConstant('{param:APIURL|}');
  TokenParam := ExpandConstant('{param:TOKEN|}');
  if UrlParam <> '' then ConfigPage.Values[0] := UrlParam;
  if TokenParam <> '' then ConfigPage.Values[1] := TokenParam;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Url, Token: string;
begin
  Result := True;
  if CurPageID = ConfigPage.ID then
  begin
    Url := Trim(ConfigPage.Values[0]);
    Token := Trim(ConfigPage.Values[1]);
    if Url = '' then
    begin
      MsgBox('Informe a URL do sistema (ex.: https://seu-dominio.com.br).', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if (Pos('http://', LowerCase(Url)) <> 1) and (Pos('https://', LowerCase(Url)) <> 1) then
    begin
      MsgBox('A URL do sistema deve começar com http:// ou https://.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if Token = '' then
    begin
      MsgBox('Informe o token do agente copiado do painel.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if (Length(Token) < 16) or (Length(Token) > 512) then
    begin
      MsgBox('Token do agente inválido. Copie o token completo (prefixo ipra_).', mbError, MB_OK);
      Result := False;
      Exit;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM {#MyAppExeName} /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := '';
end;

function StartAgentHidden(): Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec(
    ExpandConstant('{sys}\wscript.exe'),
    '"' + ExpandConstant('{app}\start-hidden.vbs') + '"',
    ExpandConstant('{app}'),
    SW_HIDE,
    ewNoWait,
    ResultCode
  );
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Params: string;
  ResultCode: Integer;
begin
  if CurStep <> ssPostInstall then Exit;

  Params := '--setup --api-url="' + Trim(ConfigPage.Values[0]) +
    '" --token="' + Trim(ConfigPage.Values[1]) + '"';
  if not Exec(
    ExpandConstant('{app}\{#MyAppExeName}'),
    Params,
    ExpandConstant('{app}'),
    SW_HIDE,
    ewWaitUntilTerminated,
    ResultCode
  ) then
  begin
    MsgBox(
      'Não foi possível executar o iPepper Print Agent para validar a configuração: ' +
      SysErrorMessage(ResultCode),
      mbError,
      MB_OK
    );
    Exit;
  end;

  if ResultCode <> 0 then
  begin
    MsgBox(
      'A configuração foi salva, mas o servidor recusou a URL/token (código ' +
      IntToStr(ResultCode) + ').' + #13#10 +
      'Confira a URL e o token no painel e use o atalho "Configurar iPepper Print Agent" no Menu Iniciar.',
      mbError,
      MB_OK
    );
    Exit;
  end;

  if not StartAgentHidden() then
  begin
    MsgBox(
      'O agente foi configurado, mas não foi possível iniciá-lo agora. ' +
      'Use o atalho "Iniciar iPepper Print Agent agora" no Menu Iniciar.',
      mbInformation,
      MB_OK
    );
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ResultCode: Integer;
begin
  if CurUninstallStep = usUninstall then
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM {#MyAppExeName} /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;
