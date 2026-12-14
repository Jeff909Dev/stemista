# Usage: stop-engine.ps1 [-Support <a user's Stemista folder>] [-LogFile <log>]
#
# Stops every Stemista engine that runs from an installed environment, so the installer can replace its files: on
# Windows a running Python holds its .pyd files and the VST3's DLL open, and uv cannot replace a file in use. An
# engine is a python.exe (or pythonw.exe) whose command line runs `-m stemista_engine` (the server or one of its
# workers) and whose executable lives under <user>\AppData\Local\Stemista\engine-venv (the environment's launcher)
# or ...\Stemista\python (the uv-managed Python that launcher starts). A development engine (`uv run` in a checkout)
# is never touched. Each one stops with its whole process tree (workers, stemista-render, ffmpeg).
#
# Without -Support it stops the engines of every user: the installer runs it elevated before it copies files
# (PrepareToInstall) and before it uninstalls. install-engine.ps1 runs it with -Support for the user it sets up.
# Always exits 0: a process that will not stop shows up later as a file in use, which Setup reports.
param(
  [string]$Support = '',
  [string]$LogFile = ''
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Continue'

# Started from PowerShell 7, directly or through another program, Windows PowerShell inherits PowerShell 7's module
# path and cannot load its own modules (Get-CimInstance fails). Its own folders, then.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $PSHOME 'Modules')) -join ';'
}
$utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Log([string]$Message) {
  [Console]::Out.WriteLine("Stemista engine: $Message")
  if ($LogFile) {
    try { [System.IO.File]::AppendAllText($LogFile, "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message`r`n", $utf8) } catch { }
  }
}

if ($Support) {
  $where = [regex]::Escape($Support.TrimEnd('\', '/')) + '\\(engine-venv|python)\\'
} else {
  $where = '\\AppData\\Local\\Stemista\\(engine-venv|python)\\'
}
$module = '(^|\s)-m\s+"?stemista_engine(\.\w+)*"?(\s|$)'

try {
  $processes = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction Stop)
} catch {
  Write-Log "could not list processes: $($_.Exception.Message)"
  exit 0
}

$stopped = @()
foreach ($p in $processes) {
  $exe = [string]$p.ExecutablePath
  $command = [string]$p.CommandLine
  if (-not $exe -or -not $command) { continue }
  if ($exe -notmatch $where -or $command -notmatch $module) { continue }
  Write-Log "stopping the engine running from $exe (pid $($p.ProcessId)) and its child processes"
  $out = & "$env:SystemRoot\System32\taskkill.exe" /PID $p.ProcessId /T /F 2>&1
  foreach ($line in @($out)) { if ("$line".Trim()) { Write-Log "  $line" } }
  $stopped += [int]$p.ProcessId
}

# taskkill returns once the processes are told to end; wait until they have, so their files are free.
foreach ($id in $stopped) {
  try { Wait-Process -Id $id -Timeout 15 -ErrorAction Stop } catch { }
}
exit 0
