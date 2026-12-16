Option Explicit
Dim shell, files, folder, executable, launcher, powershell, environment, command, i
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
folder = files.GetParentFolderName(WScript.ScriptFullName)
executable = files.BuildPath(folder, "node_modules\electron\dist\electron.exe")
If Not files.FileExists(executable) Then
  MsgBox "Run npm install in " & folder & " first.", vbExclamation, "Phasma Harness"
  WScript.Quit 1
End If
shell.CurrentDirectory = folder
Set environment = shell.Environment("Process")
environment.Remove "ELECTRON_RUN_AS_NODE"
launcher = files.BuildPath(folder, "src\launch-win.ps1")
If files.FileExists(launcher) Then
  powershell = shell.ExpandEnvironmentStrings("%WINDIR%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
  If Not files.FileExists(powershell) Then powershell = "powershell.exe"
  command = QuoteArg(powershell) & " -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(launcher) & " -AppFolder " & QuoteArg(folder)
  For i = 0 To WScript.Arguments.Count - 1
    command = command & " " & QuoteArg(WScript.Arguments(i))
  Next
  shell.Run command, 0, False
Else
  command = QuoteArg(executable) & " " & QuoteArg(folder)
  For i = 0 To WScript.Arguments.Count - 1
    command = command & " " & QuoteArg(WScript.Arguments(i))
  Next
  shell.Run command, 1, False
End If

Function QuoteArg(value)
  Dim result, idx, ch, backslashes
  result = Chr(34)
  backslashes = 0
  For idx = 1 To Len(value)
    ch = Mid(value, idx, 1)
    If ch = "\" Then
      backslashes = backslashes + 1
    ElseIf ch = Chr(34) Then
      result = result & String(backslashes * 2 + 1, "\") & Chr(34)
      backslashes = 0
    Else
      If backslashes > 0 Then
        result = result & String(backslashes, "\")
        backslashes = 0
      End If
      result = result & ch
    End If
  Next
  If backslashes > 0 Then result = result & String(backslashes * 2, "\")
  QuoteArg = result & Chr(34)
End Function
