' Inicia o iPepper Print Agent sem janela de console.
' Usado pelo atalho de inicialização automática (HKCU\...\Run) e pelo instalador.
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
shell.Run Chr(34) & folder & "\iPepperPrintAgent.exe" & Chr(34), 0, False
