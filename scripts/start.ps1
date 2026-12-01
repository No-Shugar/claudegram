# Supervisor: keeps the voice sidecar and the bot daemon running (used by the logon task, or by hand).
# Daemon exit codes: 0 clean stop -> end; 2 config error -> retry in 10 min; 3 already running -> check every
# minute; anything else (crash) -> restart with backoff. To stop the bot for good: Disable-ScheduledTask claudegram.
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force logs, data\inbox | Out-Null

function Start-VoiceIfDown {
  # voice is optional: only when its venv was set up (README → Voice)
  if (-not (Test-Path "$root\voice\.venv\Scripts\python.exe")) { return }
  $up = Get-NetTCPConnection -LocalPort 47822 -State Listen -ErrorAction SilentlyContinue
  if (-not $up) {
    Start-Process -WindowStyle Hidden -FilePath "$root\voice\.venv\Scripts\python.exe" `
      -ArgumentList "-I", "voice\server.py", "--inbox", "data\inbox" `
      -RedirectStandardOutput "logs\voice.out.log" -RedirectStandardError "logs\voice.err.log"
  }
}

$delay = 10
while ($true) {
  Start-VoiceIfDown
  $started = Get-Date
  $p = Start-Process -WindowStyle Hidden -FilePath "node" -ArgumentList "dist\daemon.js" -PassThru -Wait `
    -RedirectStandardOutput "logs\daemon.out.log" -RedirectStandardError "logs\daemon.err.log"
  $code = $p.ExitCode
  Add-Content -Path "logs\supervisor.log" -Value "$(Get-Date -Format o) daemon exited with code $code"
  # 0 = deliberate stop: end. The supervisor never ends otherwise, so the task's 5-minute safety tick
  # only ever revives a supervisor that died, never one that chose to wait.
  if ($code -eq 0) { break }
  # 2 = config error: restarting fast will not help; try again in 10 min (the Telegram notice is throttled).
  if ($code -eq 2) { Start-Sleep -Seconds 600; continue }
  # 3 = a daemon is already running without us (e.g. we died and were revived): watch for it to go away.
  if ($code -eq 3) { Start-Sleep -Seconds 60; continue }
  # planned restart (scripts\restart.mjs left the marker just before stopping the daemon): not a crash, no backoff.
  # The marker counts ONCE and only while fresh: it is moved to daemon.restarted (the daemon reads that for its
  # "update" notice). A daemon that then fails to start exits again with no marker -> normal crash backoff.
  $marker = "data\daemon.restart"
  if ((Test-Path $marker) -and (((Get-Date) - (Get-Item $marker).LastWriteTime).TotalSeconds -lt 120)) {
    Move-Item -Force $marker "data\daemon.restarted"
    Add-Content -Path "logs\supervisor.log" -Value "$(Get-Date -Format o) planned restart"
    $delay = 10
    Start-Sleep -Seconds 2
    continue
  }
  Remove-Item -Force $marker -ErrorAction SilentlyContinue # a stale marker says nothing about this exit
  # crash: restart; back off if it keeps crashing quickly (max 5 min between attempts)
  if (((Get-Date) - $started).TotalMinutes -gt 10) { $delay = 10 } else { $delay = [Math]::Min($delay * 2, 300) }
  Start-Sleep -Seconds $delay
}
