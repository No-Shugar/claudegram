' Starts scripts\start.ps1 (the bot's supervisor) with NO window at all, and waits for it.
' Used by the logon task: powershell -WindowStyle Hidden still shows a console window when started by
' Task Scheduler, and closing that window kills the supervisor. wscript has no console of its own.
' Waiting (last argument True) keeps the task "running", so the task's 5-minute tick stays a no-op.
Dim here, cmd
here = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & here & "\start.ps1"""
WScript.Quit CreateObject("WScript.Shell").Run(cmd, 0, True)
