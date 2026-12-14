# Usage: install-engine.ps1 [-Engine <engine folder>] [-UserHome <home folder>]
#
# Sets up Stemista's engine for the user who runs it, after the engine payload landed in
# C:\Program Files\Stemista\engine (its source, stemista-render.exe and the pinned uv in bin\uv.exe). The installer
# runs it as the user who started Setup (not elevated), hidden, and waits for it:
#
#   1. engine.json steps aside while the environment changes, so a plug-in that is still open cannot start the old
#      engine halfway through, and an engine that runs from this environment stops (stop-engine.ps1): on Windows a
#      running Python keeps its .pyd files open and uv cannot replace them.
#   2. uv creates the engine's environment in <home>\AppData\Local\Stemista\engine-venv from the payload's uv.lock
#      (--frozen, no dev tools), with a Python 3.12 that uv manages and keeps in ...\Stemista\python. Its downloads
#      cache in ...\Stemista\Cache\uv. With an NVIDIA GPU that CUDA 12.6 runs on (nvidia-smi lists it with driver
#      527.41 or later and compute capability 5.0 or more) it installs the `cuda` extra, and when that download or
#      its import check fails it installs the `cpu` extra instead. The engine itself installs editable, so it runs
#      from the payload, where it finds stemista-render.exe.
#   3. A check that the engine imports, torch included, then the environment's Python writes
#      <home>\AppData\Local\Stemista\engine.json, as `python -m stemista_engine.launch install` does in a checkout:
#      how the plug-in starts the engine.
#
# The separation and beat models are not downloaded here: the first job does it, as in a checkout.
#
# When the engine cannot be set up (no internet), the install still succeeds: the engine.json that worked before
# comes back if its engine still imports, and otherwise engine.json says why in its `error` field, which the
# plug-in shows in the UI (plugin/src/engine/EngineClient.cpp). Exits 0 when the engine is set up, 1 when not; Setup ignores the status.
# Logs to stdout and to <home>\AppData\Local\Stemista\Logs\install.log, uv's and Python's output included.
#
# STEMISTA_INSTALL_NVIDIA_SMI stands in for nvidia-smi.exe ("none": no NVIDIA driver; tests only), and
# STEMISTA_INSTALL_UV_CACHE for the uv cache. This file stays ASCII: Windows PowerShell 5.1 reads a .ps1 without a
# BOM in the ANSI code page.
param(
  [string]$Engine = (Join-Path (Split-Path -Parent $PSScriptRoot) 'engine'),
  [string]$UserHome = $env:USERPROFILE
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

# Started from PowerShell 7, directly or through another program, Windows PowerShell inherits PowerShell 7's module
# path and cannot load its own modules (Get-CimInstance fails). Its own folders, then.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $PSHOME 'Modules')) -join ';'
}

# Measured on the Windows runner with download-size.py: uv.lock's wheels plus the managed Python (README.md).
$CpuDownload = 'about 400 MB'
$CudaDownload = 'about 2.9 GB'

$Engine = $Engine.TrimEnd('\', '/')
$UserHome = $UserHome.TrimEnd('\', '/')
$support = Join-Path $UserHome 'AppData\Local\Stemista'
$venv = Join-Path $support 'engine-venv'
$python = Join-Path $venv 'Scripts\python.exe'
$logs = Join-Path $support 'Logs'
$logfile = Join-Path $logs 'install.log'
$json = Join-Path $support 'engine.json'
$previous = Join-Path $support 'engine.json.previous'
$uv = Join-Path $Engine 'bin\uv.exe'
$cache = if ($env:STEMISTA_INSTALL_UV_CACHE) { $env:STEMISTA_INSTALL_UV_CACHE } else { Join-Path $support 'Cache\uv' }
$details = 'Details: %USERPROFILE%\AppData\Local\Stemista\Logs\install.log'
$utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Log([string]$Message) {
  [Console]::Out.WriteLine("Stemista engine: $Message")
  if (Test-Path -LiteralPath $logs -PathType Container) {
    try { [System.IO.File]::AppendAllText($logfile, "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message`r`n", $utf8) } catch { }
  }
}

# One argument as the Microsoft C runtime parses a command line (CommandLineToArgvW): quoted when it holds a space,
# a tab or a quote, with the backslashes before a quote doubled. Windows PowerShell 5.1's own `& exe args` gets an
# argument that ends in a backslash or holds a quote wrong.
function ConvertTo-Argument([string]$Value) {
  if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
  $b = New-Object System.Text.StringBuilder
  [void]$b.Append([char]'"')
  $slashes = 0
  foreach ($c in $Value.ToCharArray()) {
    if ($c -eq [char]'\') { $slashes++; continue }
    if ($c -eq [char]'"') { [void]$b.Append([char]'\', 2 * $slashes + 1) } else { [void]$b.Append([char]'\', $slashes) }
    [void]$b.Append($c)
    $slashes = 0
  }
  [void]$b.Append([char]'\', 2 * $slashes)
  [void]$b.Append([char]'"')
  return $b.ToString()
}

# Runs a program hidden, with this process's environment, and appends what it prints to install.log as UTF-8.
# Returns its exit code and output; -1 when it could not start or ran past the timeout.
function Invoke-Program([string]$File, [string[]]$Arguments, [int]$TimeoutSeconds = 0) {
  $line = (@($Arguments) | ForEach-Object { ConvertTo-Argument $_ }) -join ' '
  Write-Log "> $File $line"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = $line
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $utf8
  $psi.StandardErrorEncoding = $utf8
  $psi.WorkingDirectory = $support
  try {
    $p = [System.Diagnostics.Process]::Start($psi)
  } catch {
    Write-Log "could not start ${File}: $($_.Exception.Message)"
    return [pscustomobject]@{ Code = -1; Output = $_.Exception.Message }
  }
  $out = $p.StandardOutput.ReadToEndAsync()
  $err = $p.StandardError.ReadToEndAsync()
  $code = -1
  if ($TimeoutSeconds -gt 0) {
    if ($p.WaitForExit($TimeoutSeconds * 1000)) { $p.WaitForExit(); $code = $p.ExitCode }
    else { try { $p.Kill() } catch { }; Write-Log "stopped $File after $TimeoutSeconds s" }
  } else {
    $p.WaitForExit()
    $code = $p.ExitCode
  }
  $text = "$($out.Result)$($err.Result)"
  if ($text.Trim()) {
    try { [System.IO.File]::AppendAllText($logfile, $text.TrimEnd() + "`r`n", $utf8) } catch { }
  }
  return [pscustomobject]@{ Code = $code; Output = $text }
}

# The Python an engine.json names, when the file names one that exists; else ''.
function Get-EnginePython([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
  try {
    $spec = [System.IO.File]::ReadAllText($Path, $utf8) | ConvertFrom-Json
    $field = $spec.PSObject.Properties['python']
    if (-not $field -or -not $field.Value -or -not (Test-Path -LiteralPath ([string]$field.Value) -PathType Leaf)) { return '' }
    return [string]$field.Value
  } catch {
    return ''
  }
}

function Test-EngineJson([string]$Path) {
  return [bool](Get-EnginePython $Path)
}

# The engine imports with this Python, torch and its native libraries included; its output goes to install.log.
function Invoke-ImportCheck([string]$Exe) {
  return Invoke-Program $Exe @('-c', "import stemista_engine.server, imageio_ffmpeg, deno, torch; print('torch', torch.__version__, 'cuda' if torch.cuda.is_available() else 'cpu')")
}

# Puts back the engine.json that worked before, or leaves the reason in engine.json for the plug-in. The one from
# before comes back only if its engine still imports: when it names this run's environment, a uv sync that
# succeeded before a later step failed (the CUDA build that does not load, then no network for the CPU build) has
# changed what it runs.
function Exit-NotSetUp([string]$Message) {
  Write-Log "not set up: $Message"
  try {
    $before = Get-EnginePython $previous
    $works = [bool]$before
    if ($works -and $before.StartsWith("$venv\", [StringComparison]::OrdinalIgnoreCase)) {
      $works = (Invoke-ImportCheck $before).Code -eq 0
      if (-not $works) { Write-Log "the engine.json from before names $before, which no longer imports" }
    }
    if ($works) {
      if (Test-Path -LiteralPath $json) { [System.IO.File]::Delete($json) }
      [System.IO.File]::Move($previous, $json)
      Write-Log "keeping $json, whose engine still works"
    } else {
      if (Test-Path -LiteralPath $previous) { [System.IO.File]::Delete($previous) }
      $text = @{ error = $Message } | ConvertTo-Json -Compress
      [System.IO.File]::WriteAllText($json, "$text`n", $utf8)
    }
  } catch {
    Write-Log "could not write ${json}: $($_.Exception.Message)"
  }
  exit 1
}

# The name of an NVIDIA GPU the CUDA build of torch runs on, or ''.
function Find-CudaGpu {
  $smi = $env:STEMISTA_INSTALL_NVIDIA_SMI
  if (-not $smi) {
    foreach ($candidate in @((Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'),
        (Join-Path $env:ProgramFiles 'NVIDIA Corporation\NVSMI\nvidia-smi.exe'))) {
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { $smi = $candidate; break }
    }
  }
  if (-not $smi -or $smi -eq 'none' -or -not (Test-Path -LiteralPath $smi -PathType Leaf)) {
    Write-Log 'no NVIDIA driver (nvidia-smi.exe): the CPU build'
    return ''
  }
  $r = Invoke-Program $smi @('--query-gpu=name,driver_version,compute_cap', '--format=csv,noheader') 30
  if ($r.Code -ne 0) {
    Write-Log "nvidia-smi.exe failed (exit $($r.Code)): the CPU build"
    return ''
  }
  $invariant = [System.Globalization.CultureInfo]::InvariantCulture
  foreach ($row in ($r.Output -split "`r?`n")) {
    $fields = @($row.Split(',') | ForEach-Object { $_.Trim() })
    if ($fields.Count -lt 3 -or -not $fields[0]) { continue }
    $driver = $null
    $capability = 0.0
    if (-not [System.Version]::TryParse($fields[1], [ref]$driver) -or
        -not [double]::TryParse($fields[2], [System.Globalization.NumberStyles]::Float, $invariant, [ref]$capability)) {
      Write-Log "cannot read nvidia-smi.exe's line '$row'"
      continue
    }
    if ($driver -lt [System.Version]'527.41') {
      Write-Log "$($fields[0]): driver $driver is older than 527.41, which CUDA 12 needs"
    } elseif ($capability -lt 5.0) {
      Write-Log "$($fields[0]): compute capability $($fields[2]) is older than 5.0"
    } else {
      return $fields[0]
    }
  }
  return ''
}

try {
  if (-not (Test-Path -LiteralPath $uv -PathType Leaf) -or
      -not (Test-Path -LiteralPath (Join-Path $Engine 'pyproject.toml') -PathType Leaf) -or
      -not (Test-Path -LiteralPath (Join-Path $Engine 'uv.lock') -PathType Leaf)) {
    Write-Log "no engine payload at $Engine"
    exit 1
  }

  [void][System.IO.Directory]::CreateDirectory($logs)
  Write-Log "setting up the engine for $env:USERNAME in $venv"

  # 1. engine.json aside, and the engine of this environment stopped.
  if (Test-Path -LiteralPath $json -PathType Leaf) {
    if (Test-Path -LiteralPath $previous) { [System.IO.File]::Delete($previous) }
    [System.IO.File]::Move($json, $previous)
  }
  & (Join-Path $PSScriptRoot 'stop-engine.ps1') -Support $support -LogFile $logfile | Out-Null

  # 2. The environment. Only what this script sets reaches uv and Python: a variable that points Python or uv
  # elsewhere (a virtualenv, PYTHONPATH, an index, a uv.toml) would build another environment than the lock says.
  foreach ($name in @([Environment]::GetEnvironmentVariables().Keys)) {
    if ($name -match '^(UV_|PYTHON|PIP_|CONDA_|VIRTUAL_ENV$|__PYVENV_LAUNCHER__$)') {
      [Environment]::SetEnvironmentVariable($name, $null)
    }
  }
  $set = [ordered]@{
    UV_PROJECT_ENVIRONMENT = $venv
    UV_PYTHON_INSTALL_DIR = (Join-Path $support 'python')
    UV_CACHE_DIR = $cache
    UV_PYTHON_PREFERENCE = 'only-managed'
    UV_PYTHON_INSTALL_REGISTRY = '0'
    UV_NO_CONFIG = '1'
    UV_NO_PROGRESS = '1'
    USERPROFILE = $UserHome
    PYTHONUTF8 = '1'
    PYTHONIOENCODING = 'utf-8'
  }
  foreach ($k in $set.Keys) { [Environment]::SetEnvironmentVariable($k, $set[$k]) }

  $gpu = Find-CudaGpu
  $builds = if ($gpu) { @('cuda', 'cpu') } else { @('cpu') }
  if ($gpu) { Write-Log "NVIDIA GPU: $gpu, so the CUDA build, with the CPU build if it fails" }

  $done = ''
  $failure = ''
  foreach ($build in $builds) {
    Write-Log "installing the $build build of the engine's packages ($(if ($build -eq 'cuda') { $CudaDownload } else { $CpuDownload }) to download)"
    $sync = Invoke-Program $uv @('sync', '--project', $Engine, '--frozen', '--no-dev', '--python', '3.12', '--extra', $build)
    if ($sync.Code -ne 0) {
      $failure = 'download'
      Write-Log "uv sync of the $build build failed (exit $($sync.Code))"
      continue
    }
    # 3. The engine imports, torch with its native libraries included.
    $check = Invoke-ImportCheck $python
    if ($check.Code -ne 0) {
      $failure = if ($check.Output -match 'DLL load failed|WinError 126|vc_redist') { 'runtime' } else { 'imports' }
      Write-Log "the $build build does not import (exit $($check.Code))"
      continue
    }
    $done = $build
    break
  }

  if (-not $done) {
    $size = $CpuDownload
    switch ($failure) {
      'download' {
        Exit-NotSetUp "Stemista's engine is not installed: the installer could not download its Python packages ($size). Connect this PC to the internet and run the Stemista installer again. $details"
      }
      'runtime' {
        Exit-NotSetUp "Stemista's engine does not start: Windows is missing the Microsoft Visual C++ Redistributable (x64). Install it from https://aka.ms/vs/17/release/vc_redist.x64.exe, then run the Stemista installer again. $details"
      }
      default {
        Exit-NotSetUp "Stemista's engine does not start: its environment is incomplete. Run the Stemista installer again. $details"
      }
    }
  }

  $launch = Invoke-Program $python @('-m', 'stemista_engine.launch', 'install')
  if ($launch.Code -ne 0 -or -not (Test-EngineJson $json)) {
    Exit-NotSetUp "Stemista's engine could not write its settings. Run the Stemista installer again. $details"
  }
  if (Test-Path -LiteralPath $previous) { [System.IO.File]::Delete($previous) }
  Write-Log "set up: $json ($done build)"
  exit 0
} catch {
  Exit-NotSetUp "Stemista's engine could not be set up: $($_.Exception.Message). Run the Stemista installer again. $details"
}
