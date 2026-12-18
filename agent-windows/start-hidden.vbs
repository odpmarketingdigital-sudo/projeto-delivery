' Inicia o iPepper Print Agent sem janela de console.
' Usado pelo atalho de inicializacao automatica (HKCU\...\Run), pelo instalador
' e pelos atalhos do Menu Iniciar (ex.: start-hidden.vbs --gui).
' Mantenha este arquivo em ASCII puro (o Windows Script Host le .vbs como ANSI).
Option Explicit
Dim fso, shell, folder, exePath, args, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
exePath = fso.BuildPath(folder, "iPepperPrintAgent.exe")
args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " " & QuoteArg(WScript.Arguments(i))
Next
shell.Run Chr(34) & exePath & Chr(34) & args, 0, False

Function QuoteArg(value)
  If InStr(value, " ") > 0 Then
    QuoteArg = Chr(34) & value & Chr(34)
  Else
    QuoteArg = value
  End If
End Function
