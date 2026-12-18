; Instalador Inno Setup 6 do iPepper Print Agent (Windows x64).
; Experiência "sem terminal": o usuário informa apenas o Token do Agente,
; a URL do sistema já vem preenchida (https://ipepper.com.br), o instalador
; grava %APPDATA%\iPepperPrintAgent\config.json e inicia o agente oculto.
;
; Gere o .exe antes com: node agent-windows/build.cjs
; Compile com: node agent-windows/build.cjs --installer (ou ISCC.exe este arquivo).

#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif

#define MyAppName "iPepper Print Agent"
#define MyAppShortName "iPepper Impressão"
#define MyAppPublisher "iPepper"
#define MyAppExeName "iPepperPrintAgent.exe"
#define MyAppDataDirName "iPepperPrintAgent"
#define MyDefaultApiUrl "https://ipepper.com.br"
#define MyRunKey "Software\Microsoft\Windows\CurrentVersion\Run"

[Setup]
AppId={{7B9C0E63-2F1A-4A58-9C67-3D2B6A1E5F84}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\{#MyAppDataDirName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
DisableReadyPage=yes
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

[Tasks]
Name: "customurl"; Description: "Usar outro endereço do sistema (somente para testes locais - não marque na loja)"; GroupDescription: "Opções avançadas:"; Flags: unchecked

[Files]
Source: "..\dist\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\start-hidden.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\reconfigure-token.vbs"; DestDir: "{app}"; Flags: ignoreversion

[Dirs]
Name: "{userappdata}\{#MyAppDataDirName}"

[Icons]
Name: "{userprograms}\{#MyAppName}\Reconfigurar Token - {#MyAppShortName}"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\reconfigure-token.vbs"""; Comment: "Troca o Token do Agente sem terminal"
Name: "{userprograms}\{#MyAppName}\Iniciar {#MyAppShortName} agora"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-hidden.vbs"""; Comment: "Inicia o agente em segundo plano (sem janela)"
Name: "{userprograms}\{#MyAppName}\Abrir pasta de configuração e logs"; Filename: "{userappdata}\{#MyAppDataDirName}"; Comment: "config.json, agent-state.json e agent.log"

[Registry]
Root: HKCU; Subkey: "{#MyRunKey}"; ValueType: string; ValueName: "iPepperPrintAgent"; ValueData: """{sys}\wscript.exe"" ""{app}\start-hidden.vbs"""; Flags: uninsdeletevalue

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-hidden.vbs"""; Description: "Iniciar o {#MyAppShortName} agora (fica rodando em segundo plano, sem janela)"; Flags: nowait runhidden postinstall; Check: AgentIsConfigured

[UninstallDelete]
Type: filesandordirs; Name: "{userappdata}\{#MyAppDataDirName}"

[Code]
var
  TokenPage: TInputQueryWizardPage;
  UrlPage: TInputQueryWizardPage;

function JsonEscape(const Value: string): string;
var
  I: Integer;
  Ch: Char;
begin
  Result := '';
  for I := 1 to Length(Value) do
  begin
    Ch := Value[I];
    case Ch of
      '\': Result := Result + '\\';
      '"': Result := Result + '\"';
      #9: Result := Result + '\t';
      #10: Result := Result + '\n';
      #13: Result := Result + '\r';
    else
      Result := Result + Ch;
    end;
  end;
end;

function AgentConfigDir(): string;
begin
  Result := ExpandConstant('{userappdata}\{#MyAppDataDirName}');
end;

function AgentConfigPath(): string;
begin
  Result := AgentConfigDir() + '\config.json';
end;

function NormalizeUrl(const Value: string): string;
begin
  Result := Trim(Value);
  while (Length(Result) > 0) and (Result[Length(Result)] = '/') do
    Delete(Result, Length(Result), 1);
end;

function SelectedApiUrl(): string;
begin
  Result := NormalizeUrl(UrlPage.Values[0]);
  if Result = '' then
    Result := '{#MyDefaultApiUrl}';
end;

function SaveAgentConfig(const ApiUrl, Token: string): Boolean;
var
  ConfigDir, Json: string;
begin
  Result := False;
  ConfigDir := AgentConfigDir();
  if not ForceDirectories(ConfigDir) then
  begin
    Log('Falha ao criar a pasta ' + ConfigDir);
    Exit;
  end;
  Json := '{' + #13#10 +
    '  "api_url": "' + JsonEscape(ApiUrl) + '",' + #13#10 +
    '  "agent_token": "' + JsonEscape(Token) + '"' + #13#10 +
    '}' + #13#10;
  if not SaveStringToFile(AgentConfigPath(), Json, False) then
  begin
    Log('Falha ao gravar ' + AgentConfigPath());
    Exit;
  end;
  Log('config.json gravado em ' + AgentConfigPath());
  Result := True;
end;

procedure InitializeWizard;
var
  DefaultUrl, UrlParam, TokenParam: string;
begin
  DefaultUrl := '{#MyDefaultApiUrl}';
  UrlParam := Trim(ExpandConstant('{param:APIURL|}'));
  TokenParam := Trim(ExpandConstant('{param:TOKEN|}'));

  TokenPage := CreateInputQueryPage(
    wpSelectTasks,
    'Token do Agente',
    'Cole o Token do Agente do iPepper',
    'No painel do iPepper, abra Configurações > Impressão & Agente Local, ' +
    'clique em "Gerar token" e depois em "Copiar token". Cole o código no campo ' +
    'abaixo (Ctrl+V) e clique em Avançar. O endereço do sistema (' + DefaultUrl + ') ' +
    'já vai configurado — não precisa preencher nada além do token.'
  );
  TokenPage.Add('Token do Agente (cole aqui):', False);
  TokenPage.Values[0] := TokenParam;

  UrlPage := CreateInputQueryPage(
    TokenPage.ID,
    'Endereço do sistema (teste local)',
    'Informe o endereço do sistema usado nos testes locais',
    'Este campo é usado somente em testes locais (ex.: http://localhost:3000). ' +
    'Na instalação normal da loja, mantenha ' + DefaultUrl + '.'
  );
  UrlPage.Add('Endereço do sistema (URL):', False);
  if UrlParam <> '' then
    UrlPage.Values[0] := NormalizeUrl(UrlParam)
  else
    UrlPage.Values[0] := DefaultUrl;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PageID = UrlPage.ID then
    Result := not WizardIsTaskSelected('customurl');
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Url, Token: string;
begin
  Result := True;
  if CurPageID = TokenPage.ID then
  begin
    Token := Trim(TokenPage.Values[0]);
    if Token = '' then
    begin
      MsgBox('Cole o Token do Agente copiado do painel do iPepper para continuar.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if (Length(Token) < 16) or (Length(Token) > 512) then
    begin
      MsgBox('O Token do Agente não parece completo. Copie novamente o token inteiro no painel (começa com ipra_).', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    TokenPage.Values[0] := Token;
  end
  else if CurPageID = UrlPage.ID then
  begin
    Url := NormalizeUrl(UrlPage.Values[0]);
    if Url = '' then Url := '{#MyDefaultApiUrl}';
    if (Pos('http://', LowerCase(Url)) <> 1) and (Pos('https://', LowerCase(Url)) <> 1) then
    begin
      MsgBox('O endereço do sistema deve começar com http:// ou https://.', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    UrlPage.Values[0] := Url;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM {#MyAppExeName} /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := '';
end;

function AgentIsConfigured(): Boolean;
begin
  Result := Trim(TokenPage.Values[0]) <> '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ApiUrl, Token: string;
begin
  if CurStep <> ssPostInstall then Exit;

  ApiUrl := SelectedApiUrl();
  Token := Trim(TokenPage.Values[0]);

  if Token = '' then
  begin
    Log('Token do Agente não informado; config.json não foi gravado.');
    if not WizardSilent then
      MsgBox(
        'O Token do Agente não foi informado, então o agente ainda não está configurado.' + #13#10 +
        'Use o atalho "Reconfigurar Token - {#MyAppShortName}" no Menu Iniciar para colar o token.',
        mbInformation,
        MB_OK
      );
    Exit;
  end;

  if not SaveAgentConfig(ApiUrl, Token) then
  begin
    MsgBox(
      'Não foi possível salvar a configuração do agente em:' + #13#10 +
      AgentConfigPath() + #13#10#13#10 +
      'Feche o instalador e tente novamente.',
      mbError,
      MB_OK
    );
    Exit;
  end;

  // O início do agente (oculto) é feito pela entrada [Run] com
  // `Flags: postinstall` e `Check: AgentIsConfigured` — vale tanto para a
  // instalação interativa (ao clicar em Concluir) quanto para a silenciosa.
  Log('Token do Agente salvo; o agente será iniciado oculto ao final da instalação.');
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpFinished then
  begin
    if AgentIsConfigured() then
      WizardForm.FinishedLabel.Caption :=
        'O {#MyAppShortName} foi instalado e já está rodando em segundo plano (sem janela). ' +
        'Ele inicia junto com o Windows e imprime os pedidos automaticamente.' +
        #13#10#13#10 +
        'Para trocar o Token do Agente, use o atalho "Reconfigurar Token - {#MyAppShortName}" no Menu Iniciar.'
    else
      WizardForm.FinishedLabel.Caption :=
        'O {#MyAppShortName} foi instalado, mas ainda falta o Token do Agente.' +
        #13#10#13#10 +
        'Abra o atalho "Reconfigurar Token - {#MyAppShortName}" no Menu Iniciar, cole o token copiado do painel e clique em OK. ' +
        'Depois disso o agente passa a imprimir os pedidos sozinho, sem janela.';
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ResultCode: Integer;
begin
  if CurUninstallStep = usUninstall then
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM {#MyAppExeName} /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;
