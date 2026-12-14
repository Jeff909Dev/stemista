# Usage: install-check.ps1 -Installer <Stemista-<version>-Windows.exe> -Logs <folder> [-Smoke -Models <folder>]
#                          [-BlockedScripts] [-AllowEngineError]
#
# The Windows installer, end to end, on a clean machine: CI's runner (.github/workflows/windows.yml).
#   - -BlockedScripts first installs with PowerShell scripts turned off by machine policy and checks the engine.json
#     whose error says so; the normal install then runs over it, as an upgrade.
#   - It installs silently, checks every file Setup puts in Program Files and the VST3 folder, and reads engine.json.
#   - It starts the engine from engine.json as the plug-in does (its python and args, PYTHONUNBUFFERED=1 and
#     STEMISTA_PORT, no window), waits for GET http://127.0.0.1:9882/health to answer 200 and checks that a foreign
#     Host header is refused.
#   - It sets the engine up again for a second home whose path has a space and letters outside ASCII, and checks
#     that this engine answers too.
#   - It checks the bridge in the default User Library, runs engine/scripts/smoke.py with the installed engine's
#     Python (-Smoke) and measures what the engine took on disk.
#   - It uninstalls silently with both engines running, and checks that Program Files and the VST3 are gone while
#     the user's data stays.
# -AllowEngineError accepts an engine.json that says why the engine is not set up, and skips what needs the engine.
# Logs go to -Logs. Never run it on a PC you use: it installs and uninstalls Stemista for real.
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$Logs,
  [switch]$Smoke,
  [string]$Models = '',
  [switch]$AllowEngineError,
  [switch]$BlockedScripts
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
# Started from PowerShell 7, Windows PowerShell inherits PowerShell 7's module path and cannot load its own modules.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $PSHOME 'Modules')) -join ';'
}
$script:failed = 0
$port = 9882

function Pass([string]$Name) { [Console]::Out.WriteLine("ok   $Name") }
function Fail([string]$Name, [string]$Why) { [Console]::Out.WriteLine("FAIL ${Name}: $Why"); $script:failed = 1 }
function Check([string]$Name, $Ok, [string]$Why = '') { if ($Ok) { Pass $Name } else { Fail $Name $Why } }
function Get-MB([string]$Dir) {
  if (-not (Test-Path -LiteralPath $Dir)) { return 0 }
  $bytes = (Get-ChildItem -LiteralPath $Dir -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
  return [math]::Round([double]$bytes / 1MB)
}
function Show-Tail([string]$File, [int]$Lines = 40) {
  if (Test-Path -LiteralPath $File) {
    [Console]::Out.WriteLine("--- last $Lines lines of $File")
    Get-Content -LiteralPath $File -Tail $Lines -Encoding UTF8 | ForEach-Object { [Console]::Out.WriteLine("    $_") }
  }
}
# A native program with its output streamed to the log and the console; its exit code. Windows PowerShell 5.1
# turns a native program's stderr into errors, so this runs with 'Continue'.
function Invoke-Native([string]$File, [string[]]$Arguments, [string]$Log) {
  $ErrorActionPreference = 'Continue'
  & $File @Arguments 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $Log -Append | ForEach-Object { [Console]::Out.WriteLine($_) }
  return $LASTEXITCODE
}

[void][System.IO.Directory]::CreateDirectory($Logs)
$Installer = (Resolve-Path -LiteralPath $Installer).Path
$app = Join-Path $env:ProgramFiles 'Stemista'
$vst3 = Join-Path $env:CommonProgramFiles 'VST3\Stemista.vst3'
$support = Join-Path $env:USERPROFILE 'AppData\Local\Stemista'
$json = Join-Path $support 'engine.json'
$documents = [Environment]::GetFolderPath('MyDocuments')
$remote = Join-Path $documents 'Ableton\User Library\Remote Scripts\StemistaBridge\__init__.py'
$measured = [ordered]@{ installer_mb = [math]::Round((Get-Item -LiteralPath $Installer).Length / 1MB, 1) }

try {
  # --- First, with PowerShell scripts turned off by policy ---------------------------------------------------------
  # The machine policy of Group Policy's "Turn on Script Execution" set to off wins over -ExecutionPolicy Bypass, so
  # none of the installer's scripts runs. The install still succeeds, and the installer's cmd.exe step leaves an
  # engine.json whose error says why. The normal install below then runs over this one, as an upgrade would.
  if ($BlockedScripts) {
    $policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\PowerShell'
    if (-not (Test-Path -LiteralPath $policy)) { New-Item -Path $policy -Force | Out-Null }
    New-ItemProperty -LiteralPath $policy -Name EnableScripts -Value 0 -PropertyType DWord -Force | Out-Null
    try {
      $probe = Join-Path $Logs 'probe.ps1'
      $marker = Join-Path $Logs 'probe.ran'
      [System.IO.File]::WriteAllText($probe, "Set-Content -LiteralPath '$marker' -Value ran")
      $p = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Wait -PassThru -NoNewWindow `
        -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probe`""
      Check 'blocked scripts: the policy stops a script that -ExecutionPolicy Bypass would run' (-not (Test-Path -LiteralPath $marker)) 'the probe ran'
      $p = Start-Process -FilePath $Installer -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$Logs\setup-blocked.log`"") -Wait -PassThru
      Check 'blocked scripts: setup exits 0' ($p.ExitCode -eq 0) "exit $($p.ExitCode)"
    } finally {
      Remove-Item -LiteralPath $policy -Recurse -Force
    }
    $blocked = if (Test-Path -LiteralPath $json) { [System.IO.File]::ReadAllText($json) } else { '' }
    $spec = if ($blocked) { $blocked | ConvertFrom-Json } else { $null }
    $why = if ($spec -and $spec.PSObject.Properties['error']) { [string]$spec.error } else { '' }
    Check 'blocked scripts: engine.json says the PowerShell script could not run' ($why -match 'could not run its PowerShell script') "engine.json: $blocked"
    Check 'blocked scripts: engine.json names no Python' (-not ($spec -and $spec.PSObject.Properties['python'])) $blocked
    Check 'blocked scripts: the files are installed anyway' (Test-Path -LiteralPath "$app\engine\bin\uv.exe") 'no uv.exe'
    if ($blocked) { [System.IO.File]::WriteAllText((Join-Path $Logs 'engine-blocked.json'), $blocked) }
  }

  # --- Install ---------------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("installing $Installer ($($measured.installer_mb) MB)")
  $t0 = Get-Date
  $p = Start-Process -FilePath $Installer -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$Logs\setup.log`"") -Wait -PassThru
  $measured.install_seconds = [math]::Round(((Get-Date) - $t0).TotalSeconds)
  Check 'setup exits 0' ($p.ExitCode -eq 0) "exit $($p.ExitCode)"
  if ($p.ExitCode -ne 0) { Show-Tail "$Logs\setup.log" 60 }

  $files = @(
    "$vst3\Contents\x86_64-win\Stemista.vst3",
    "$vst3\Contents\x86_64-win\WebView2Loader.dll",
    "$vst3\Contents\Resources\webapp\index.html",
    "$app\Stemista.exe",
    "$app\WebView2Loader.dll",
    "$app\webapp\index.html",
    "$app\LICENSE.txt",
    "$app\engine\pyproject.toml",
    "$app\engine\uv.lock",
    "$app\engine\src\stemista_engine\server.py",
    "$app\engine\scripts\smoke.py",
    "$app\engine\bin\uv.exe",
    "$app\engine\bin\uv-LICENSE-MIT.txt",
    "$app\engine\tools\render\build\stemista-render.exe",
    "$app\StemistaBridge\__init__.py",
    "$app\scripts\install-engine.ps1",
    "$app\scripts\install-bridge.ps1",
    "$app\scripts\stop-engine.ps1",
    "$app\unins000.exe"
  )
  foreach ($f in $files) { Check "installed $f" (Test-Path -LiteralPath $f -PathType Leaf) 'missing' }
  Check 'no engine tests in the payload' (-not (Test-Path -LiteralPath "$app\engine\tests")) 'engine\tests shipped'
  Check 'no vc_redist left in Program Files' (-not (Test-Path -LiteralPath "$app\vc_redist.x64.exe")) 'it is there'

  # --- engine.json -----------------------------------------------------------------------------------------------
  Show-Tail (Join-Path $support 'Logs\install.log') 30
  Check 'engine.json written' (Test-Path -LiteralPath $json -PathType Leaf) 'missing'
  $spec = $null
  if (Test-Path -LiteralPath $json) { $spec = [System.IO.File]::ReadAllText($json) | ConvertFrom-Json }
  $engineOk = $spec -and $spec.PSObject.Properties['python'] -and (Test-Path -LiteralPath ([string]$spec.python) -PathType Leaf)
  if (-not $engineOk) {
    $why = if ($spec -and $spec.PSObject.Properties['error']) { [string]$spec.error } else { 'no python in engine.json' }
    if ($AllowEngineError) { [Console]::Out.WriteLine("note: the engine is not set up, as allowed: $why") }
    else { Fail 'engine.json names a Python' $why }
  } else {
    Pass "engine.json names $($spec.python)"
    Check 'engine.json: port 9882' ([int]$spec.port -eq $port) "port $($spec.port)"
    Check 'engine.json: python -m stemista_engine' ((@($spec.args) -join ' ') -eq '-m stemista_engine') (@($spec.args) -join ' ')
    Check 'engine.json: the environment in AppData\Local\Stemista' (([string]$spec.python).StartsWith("$support\engine-venv\", [StringComparison]::OrdinalIgnoreCase)) $spec.python
  }

  # --- The engine, started as the plug-in starts it -------------------------------------------------------------
  $engine = $null
  if ($engineOk) {
    $env:PYTHONUNBUFFERED = '1'
    $env:STEMISTA_PORT = "$port"
    $t0 = Get-Date
    $engine = Start-Process -FilePath ([string]$spec.python) -ArgumentList @($spec.args) -NoNewWindow -PassThru `
      -RedirectStandardOutput "$Logs\engine.out.log" -RedirectStandardError "$Logs\engine.err.log"
    Remove-Item Env:\PYTHONUNBUFFERED, Env:\STEMISTA_PORT
    $health = $null
    while (((Get-Date) - $t0).TotalSeconds -lt 60 -and -not $engine.HasExited) {
      try {
        $health = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/health" -TimeoutSec 5
        if ($health.StatusCode -eq 200) { break }
      } catch { }
      Start-Sleep -Milliseconds 500
    }
    $measured.health_seconds = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
    Check 'GET /health answers 200 within 60 s' ($health -and $health.StatusCode -eq 200) "after $($measured.health_seconds) s, exited: $($engine.HasExited)"
    if ($health) {
      Check '/health says ok' ($health.Content -match '"ok"\s*:\s*true') $health.Content
      [Console]::Out.WriteLine("    $($health.Content)")
    } else {
      Show-Tail "$Logs\engine.err.log" 60
    }
    $code = & "$env:SystemRoot\System32\curl.exe" -s -o NUL -w '%{http_code}' -H 'Host: attacker.example' "http://127.0.0.1:$port/health"
    Check 'a foreign Host header is refused' ($code -eq '400') "HTTP $code"
  }

  # --- A user whose home has a space and letters outside ASCII and Windows-1252 ----------------------------------
  # install-engine.ps1 from the installed payload, as Setup runs it, for a home like C:\Users\Zoe Lukasz with the
  # accents: the real uv and the real Python make the environment there (from the first install's uv cache), and
  # the engine it names answers /health. It keeps running, so the uninstall below must stop it too.
  $other = $null
  if ($engineOk) {
    $otherHome = Join-Path (Split-Path -Parent $env:USERPROFILE) ("Zo$([char]0x00EB) $([char]0x0141)ukasz Test")
    [void][System.IO.Directory]::CreateDirectory($otherHome)
    $env:STEMISTA_INSTALL_UV_CACHE = Join-Path $support 'Cache\uv'
    $line = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\scripts\install-engine.ps1`" -Engine `"$app\engine`" -UserHome `"$otherHome`""
    $t0 = Get-Date
    $p = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList $line -Wait -PassThru -NoNewWindow
    $measured.second_user_seconds = [math]::Round(((Get-Date) - $t0).TotalSeconds)
    Remove-Item Env:\STEMISTA_INSTALL_UV_CACHE
    $otherSupport = Join-Path $otherHome 'AppData\Local\Stemista'
    Check 'non-ASCII home: install-engine.ps1 exits 0' ($p.ExitCode -eq 0) "exit $($p.ExitCode)"
    if ($p.ExitCode -ne 0) { Show-Tail (Join-Path $otherSupport 'Logs\install.log') 40 }
    $otherJson = Join-Path $otherSupport 'engine.json'
    $otherSpec = if (Test-Path -LiteralPath $otherJson) { [System.IO.File]::ReadAllText($otherJson) | ConvertFrom-Json } else { $null }
    $otherPython = if ($otherSpec -and $otherSpec.PSObject.Properties['python']) { [string]$otherSpec.python } else { '' }
    Check 'non-ASCII home: engine.json names its Python' ($otherPython -and $otherPython.StartsWith($otherSupport) -and (Test-Path -LiteralPath $otherPython)) $otherPython
    if ($otherPython) {
      $savedProfile = $env:USERPROFILE
      $env:USERPROFILE = $otherHome
      $env:PYTHONUNBUFFERED = '1'
      $env:STEMISTA_PORT = "$($port + 1)"
      $other = Start-Process -FilePath $otherPython -ArgumentList @($otherSpec.args) -NoNewWindow -PassThru `
        -RedirectStandardOutput "$Logs\engine2.out.log" -RedirectStandardError "$Logs\engine2.err.log"
      $env:USERPROFILE = $savedProfile
      Remove-Item Env:\PYTHONUNBUFFERED, Env:\STEMISTA_PORT
      $health = $null
      $t0 = Get-Date
      while (((Get-Date) - $t0).TotalSeconds -lt 60 -and -not $other.HasExited) {
        try {
          $health = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$($port + 1)/health" -TimeoutSec 5
          if ($health.StatusCode -eq 200) { break }
        } catch { }
        Start-Sleep -Milliseconds 500
      }
      Check "non-ASCII home: its engine answers /health" ($health -and $health.StatusCode -eq 200) "exited: $($other.HasExited)"
      if (-not $health) { Show-Tail "$Logs\engine2.err.log" 40 }
    }
  }

  # --- The bridge ------------------------------------------------------------------------------------------------
  Check "the bridge is in $documents\Ableton\User Library\Remote Scripts" (Test-Path -LiteralPath $remote -PathType Leaf) 'missing'
  Check 'the installed bridge has no bytecode' (-not (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $remote) '__pycache__'))) 'it does'

  # --- The real chain --------------------------------------------------------------------------------------------
  if ($Smoke -and $engineOk) {
    if ($Models) { $env:STEMISTA_MODELS = $Models }
    $t0 = Get-Date
    $code = Invoke-Native ([string]$spec.python) @("$app\engine\scripts\smoke.py") "$Logs\smoke.log"
    $measured.smoke_seconds = [math]::Round(((Get-Date) - $t0).TotalSeconds)
    Check 'smoke.py passes' ($code -eq 0) "exit $code"
    if ($Models) { Remove-Item Env:\STEMISTA_MODELS }
  }

  # --- What the engine took ------------------------------------------------------------------------------------
  $measured.venv_mb = Get-MB (Join-Path $support 'engine-venv')
  $measured.python_mb = Get-MB (Join-Path $support 'python')
  $measured.uv_cache_mb = Get-MB (Join-Path $support 'Cache\uv')
  $measured.program_files_mb = Get-MB $app
  $measured.vst3_mb = Get-MB $vst3

  # --- Uninstall, with the engine still running -------------------------------------------------------------------
  $uninstaller = Join-Path $app 'unins000.exe'
  if (Test-Path -LiteralPath $uninstaller) {
    # Start-Process -Wait waits for the copy of itself the uninstaller runs from %TEMP%, too.
    $p = Start-Process -FilePath $uninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$Logs\uninstall.log`"") -Wait -PassThru
    Check 'uninstall exits 0' ($p.ExitCode -eq 0) "exit $($p.ExitCode)"
    Start-Sleep -Seconds 2
  }
  if ($engine) {
    Check 'uninstall stopped the running engine' $engine.HasExited "pid $($engine.Id) still runs"
  }
  if ($other) {
    Check "uninstall stopped the other user's engine" $other.HasExited "pid $($other.Id) still runs"
  }
  Check 'Program Files\Stemista is gone' (-not (Test-Path -LiteralPath $app)) ((Get-ChildItem -LiteralPath $app -Recurse -ErrorAction SilentlyContinue | Select-Object -First 10 | ForEach-Object { $_.FullName }) -join ', ')
  Check 'the VST3 is gone' (-not (Test-Path -LiteralPath $vst3)) 'still there'
  Check "the user's engine.json stays" (Test-Path -LiteralPath $json) 'removed'
  Check "the bridge in the user's User Library stays" (Test-Path -LiteralPath $remote) 'removed'
} finally {
  if (Test-Path -LiteralPath (Join-Path $support 'Logs')) { Copy-Item -Path (Join-Path $support 'Logs\*') -Destination $Logs -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $json) { Copy-Item -LiteralPath $json -Destination $Logs -Force -ErrorAction SilentlyContinue }
  $text = $measured | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText((Join-Path $Logs 'measured.json'), $text)
  [Console]::Out.WriteLine("measured: $text")
}

if ($script:failed) { [Console]::Out.WriteLine('install check FAILED'); exit 1 }
[Console]::Out.WriteLine('install check passed')
exit 0
