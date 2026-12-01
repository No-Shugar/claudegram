# Registers (or with -Remove, removes) a Windows logon task "claudegram" that runs scripts\start.ps1.
#   powershell -File scripts\install-task.ps1           -> show what would be registered, change nothing
#   powershell -File scripts\install-task.ps1 -Yes      -> register for the current user
#   powershell -File scripts\install-task.ps1 -Remove -Yes
param([switch]$Yes, [switch]$Remove)
$name = "claudegram"
$start = Join-Path $PSScriptRoot "start-hidden.vbs"
# wscript, not powershell: a task-started powershell shows a console window, and closing it kills the bot.
$exe = "wscript.exe"
$arg = "//B //Nologo `"$start`""

if ($Remove) {
  Write-Output "Удалить задачу Планировщика: $name"
  if ($Yes) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; Write-Output "Удалено." } else { Write-Output "Ничего не сделано. Добавь -Yes." }
  return
}

Write-Output "Задача: $name"
Write-Output "Когда:  при входе пользователя $env:USERNAME, затем проверка каждые 5 минут (если уже работает — ничего не делает)"
Write-Output "Что:    $exe $arg"
if (-not $Yes) { Write-Output "`nНичего не сделано. Чтобы зарегистрировать: добавь -Yes"; return }

$action = New-ScheduledTaskAction -Execute $exe -Argument $arg -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# Safety net: re-run every 5 minutes, starting now (not only after the next logon). While the supervisor
# lives, IgnoreNew makes this a no-op; if it ever dies (seen once, cause unknown: task result 0xC000013A),
# the next tick brings it back. start.ps1 never ends by itself except on a deliberate stop (exit 0).
$tick = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$trigger = @($logon, $tick)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Output "Зарегистрировано. Запустится при следующем входе в Windows (или сейчас: Start-ScheduledTask $name)."
