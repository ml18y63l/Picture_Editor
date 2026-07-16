' Hidden launcher - runs tray.ps1 with NO console window at all.
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\tray.ps1"""
' Second arg 0 = hidden window; False = do not wait
sh.Run cmd, 0, False
