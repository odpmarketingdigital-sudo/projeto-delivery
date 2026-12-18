' Reconfigura o Token do Agente do iPepper Impressao sem terminal.
' Atalho: Menu Iniciar > iPepper Print Agent > Reconfigurar Token - iPepper Impressao.
'
' Fluxo: pergunta o Token do Agente em uma janela simples, grava
' %APPDATA%\iPepperPrintAgent\config.json (mantendo a URL e os parametros
' atuais) e reinicia o agente em segundo plano (sem janela de CMD).
Option Explicit

Const APP_DIR_NAME = "iPepperPrintAgent"
Const CONFIG_FILE = "config.json"
Const EXE_NAME = "iPepperPrintAgent.exe"
Const START_SCRIPT = "start-hidden.vbs"
Const DEFAULT_API_URL = "https://ipepper.com.br"
Dim APP_TITLE
Const Q = """"

Dim fso, shell
Dim scriptDir, dataDir, configPath
Dim configText, apiUrl, token, jsonText

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

APP_TITLE = T("iPepper Impress\u00e3o - Reconfigurar Token")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
dataDir = fso.BuildPath(shell.ExpandEnvironmentStrings("%APPDATA%"), APP_DIR_NAME)
configPath = fso.BuildPath(dataDir, CONFIG_FILE)

configText = ReadTextFile(configPath)
apiUrl = NormalizeUrl(JsonStringValue(configText, "api_url"))
If apiUrl = "" Then apiUrl = DEFAULT_API_URL

token = InputBox( _
  T("Cole o Token do Agente do iPepper (Painel > Configura\u00e7\u00f5es > Impress\u00e3o & Agente Local) e clique em OK:") & vbCrLf & vbCrLf & _
  T("Endere\u00e7o do sistema: ") & apiUrl, _
  APP_TITLE, "", 560, 200)

token = Trim(CStr(token))
If token = "" Then WScript.Quit 0

If Len(token) < 16 Or Len(token) > 512 Then
  MsgBox T("O token n\u00e3o parece completo.") & vbCrLf & vbCrLf & _
    T("Volte ao painel, clique em Copiar token e cole o c\u00f3digo inteiro (come\u00e7a com ipra_)."), _
    vbExclamation, APP_TITLE
  WScript.Quit 1
End If

jsonText = "{" & vbCrLf & _
  "  " & Q & "api_url" & Q & ": " & Q & JsonEscape(apiUrl) & Q & "," & vbCrLf & _
  "  " & Q & "agent_token" & Q & ": " & Q & JsonEscape(token) & Q & _
  AppendNumber(configText, "poll_interval_ms") & _
  AppendNumber(configText, "request_timeout_ms") & _
  AppendNumber(configText, "printer_timeout_ms") & vbCrLf & _
  "}" & vbCrLf

If Not WriteTextFile(configPath, jsonText) Then
  MsgBox T("N\u00e3o foi poss\u00edvel salvar a configura\u00e7\u00e3o em:") & vbCrLf & configPath & vbCrLf & vbCrLf & _
    T("Feche o iPepper Impress\u00e3o e tente novamente, ou fale com o suporte."), _
    vbCritical, APP_TITLE
  WScript.Quit 1
End If

RestartAgent

MsgBox "Token salvo com sucesso!" & vbCrLf & vbCrLf & _
  T("O iPepper Impress\u00e3o j\u00e1 est\u00e1 rodando em segundo plano e voltar\u00e1 a imprimir os pedidos."), _
  vbInformation, APP_TITLE

' ---------------------------------------------------------------------------
' Texto com acentos
' ---------------------------------------------------------------------------
' O Windows Script Host le arquivos .vbs usando a pagina de codigo ANSI do
' Windows (nao UTF-8). Para nao depender da pagina de codigo do PC, este
' arquivo e 100% ASCII e os textos exibidos em InputBox/MsgBox usam T("..."),
' que troca sequencias "\uXXXX" pelos caracteres Unicode correspondentes.
Function T(text)
  Dim out, i, ch, code
  out = ""
  i = 1
  Do While i <= Len(text)
    ch = Mid(text, i, 1)
    If ch = "\" And i + 5 <= Len(text) And Mid(text, i + 1, 1) = "u" Then
      code = CLng("&H" & Mid(text, i + 2, 4))
      out = out & ChrW(code)
      i = i + 6
    Else
      out = out & ch
      i = i + 1
    End If
  Loop
  T = out
End Function

' ---------------------------------------------------------------------------
' Reinicio do agente em segundo plano
' ---------------------------------------------------------------------------

Sub RestartAgent()
  Dim startScript, exePath
  On Error Resume Next
  shell.Run "taskkill.exe /IM " & EXE_NAME & " /F", 0, True
  Err.Clear
  startScript = fso.BuildPath(scriptDir, START_SCRIPT)
  If fso.FileExists(startScript) Then
    shell.Run "wscript.exe " & Q & startScript & Q, 0, False
  Else
    exePath = fso.BuildPath(scriptDir, EXE_NAME)
    If fso.FileExists(exePath) Then shell.Run Q & exePath & Q, 0, False
  End If
  Err.Clear
  On Error GoTo 0
End Sub

' ---------------------------------------------------------------------------
' JSON minimo (leitura da configuracao atual e gravacao segura)
' ---------------------------------------------------------------------------

Function JsonEscape(value)
  Dim text
  text = CStr(value)
  text = Replace(text, "\", "\\")
  text = Replace(text, Q, "\" & Q)
  text = Replace(text, vbCrLf, "\n")
  text = Replace(text, vbCr, "\r")
  text = Replace(text, vbLf, "\n")
  text = Replace(text, vbTab, "\t")
  JsonEscape = text
End Function

Function JsonStringValue(text, key)
  Dim re, matches
  JsonStringValue = ""
  If text = "" Then Exit Function
  Set re = New RegExp
  re.IgnoreCase = True
  re.Pattern = Q & key & Q & "\s*:\s*" & Q & "([^" & Q & "]*)" & Q
  If re.Test(text) Then
    Set matches = re.Execute(text)
    JsonStringValue = matches(0).SubMatches(0)
  End If
End Function

Function JsonNumberValue(text, key)
  Dim re, matches
  JsonNumberValue = ""
  If text = "" Then Exit Function
  Set re = New RegExp
  re.Pattern = Q & key & Q & "\s*:\s*(\d+)"
  If re.Test(text) Then
    Set matches = re.Execute(text)
    JsonNumberValue = matches(0).SubMatches(0)
  End If
End Function

Function AppendNumber(existingText, key)
  Dim value
  AppendNumber = ""
  value = JsonNumberValue(existingText, key)
  If value <> "" Then
    AppendNumber = "," & vbCrLf & "  " & Q & key & Q & ": " & value
  End If
End Function

Function NormalizeUrl(value)
  Dim text
  text = Trim(CStr(value))
  Do While Len(text) > 0 And Right(text, 1) = "/"
    text = Left(text, Len(text) - 1)
  Loop
  NormalizeUrl = text
End Function

Function ReadTextFile(filePath)
  Dim f, text
  ReadTextFile = ""
  If Not fso.FileExists(filePath) Then Exit Function
  On Error Resume Next
  Set f = fso.OpenTextFile(filePath, 1, False)
  If Err.Number = 0 Then
    If Not f.AtEndOfStream Then text = f.ReadAll
    f.Close
  End If
  Err.Clear
  On Error GoTo 0
  ReadTextFile = text
End Function

Function WriteTextFile(filePath, text)
  Dim dir, f, ok
  ok = False
  On Error Resume Next
  dir = fso.GetParentFolderName(filePath)
  If Not fso.FolderExists(dir) Then fso.CreateFolder(dir)
  If Err.Number = 0 Then
    Set f = fso.CreateTextFile(filePath, True, False)
    If Err.Number = 0 Then
      f.Write text
      f.Close
      If Err.Number = 0 Then ok = True
    End If
  End If
  Err.Clear
  On Error GoTo 0
  WriteTextFile = ok
End Function
