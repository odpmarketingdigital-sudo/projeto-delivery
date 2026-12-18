' Inicia o iPepper Print Agent sem janela de console.
' Usado pelo atalho de inicializacao automatica (HKCU\...\Run), pelo instalador
' e pelo reconfigure-token.vbs.
' Mantenha este arquivo em ASCII puro (o Windows Script Host le .vbs como ANSI).
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
shell.Run Chr(34) & folder & "\iPepperPrintAgent.exe" & Chr(34), 0, False
