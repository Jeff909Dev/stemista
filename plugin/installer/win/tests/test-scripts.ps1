# Tests install-engine.ps1, install-bridge.ps1 and stop-engine.ps1 against fake payloads, homes and programs in a
# fresh folder under %TEMP% whose name has a space and a letter outside ASCII, so every path the scripts handle does.
# Never touches the real profile, Program Files or a real User Library. Each script runs in its own Windows
# PowerShell, hidden, as Setup runs it. Run on Windows PowerShell 5.1, which can compile the fake programs:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File plugin\installer\win\tests\test-scripts.ps1
#
# The fakes are one small C# program copied under several names: bin\uv.exe notes its arguments and environment and
# makes a fake environment whose Scripts\python.exe writes engine.json as stemista_engine.launch does, nvidia-smi.exe
# prints what a test gives it, and python.exe -m stemista_engine runs until it is stopped, with a child of its own.
# The stop-engine.ps1 case without -Support stops any installed Stemista engine on this PC, as an upgrade would.
# This file stays ASCII (Windows PowerShell 5.1 reads a .ps1 without a BOM in the ANSI code page): the non-ASCII
# letters are made from their code points.
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
# Started from PowerShell 7, Windows PowerShell inherits PowerShell 7's module path and cannot load its own modules.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $PSHOME 'Modules')) -join ';'
}

$scripts = Split-Path -Parent $PSScriptRoot
$utf8 = New-Object System.Text.UTF8Encoding $false
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$e = [string][char]0x00E9   # e acute
$n = [string][char]0x00D1   # N tilde
$l = [string][char]0x0141   # L stroke: outside Windows-1252, so an ANSI code path would lose it
$script:failed = 0

function Pass([string]$Name) { [Console]::Out.WriteLine("ok   $Name") }
function Fail([string]$Name, [string]$Why) { [Console]::Out.WriteLine("FAIL ${Name}: $Why"); $script:failed = 1 }
function Check([string]$Name, $Ok, [string]$Why = '') { if ($Ok) { Pass $Name } else { Fail $Name $Why } }

Add-Type -Namespace StemistaTest -Name Native -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
public static extern uint GetLongPathNameW(string shortPath, System.Text.StringBuilder longPath, uint size);
'@

# %TEMP% can be an 8.3 name (C:\Users\RUNNER~1\...), while Windows reports a process's path in full.
function Get-LongPath([string]$Path) {
  $b = New-Object System.Text.StringBuilder 1024
  $got = [StemistaTest.Native]::GetLongPathNameW($Path, $b, 1024)
  if ($got -gt 0 -and $got -lt 1024) { return $b.ToString() }
  return $Path
}

function Quote([string]$Value) {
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

# Runs one of the scripts in a hidden Windows PowerShell with extra environment variables; its exit code and output.
function Invoke-Script([string]$Script, [string[]]$Arguments, [hashtable]$Environment = @{}) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo $powershell
  $all = @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $scripts $Script)) + $Arguments
  $psi.Arguments = (@($all) | ForEach-Object { Quote $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  foreach ($k in $Environment.Keys) { $psi.EnvironmentVariables[$k] = [string]$Environment[$k] }
  $p = [System.Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEndAsync()
  $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(180000)) { $p.Kill(); throw "$Script ran for more than 3 minutes" }
  $p.WaitForExit()
  return [pscustomobject]@{ Code = $p.ExitCode; Output = "$($out.Result)$($err.Result)" }
}

function Start-Fake([string]$Exe, [string[]]$Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo $Exe
  $psi.Arguments = (@($Arguments) | ForEach-Object { Quote $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  return [System.Diagnostics.Process]::Start($psi)
}

function Test-Running([int]$Id) {
  return [bool](Get-Process -Id $Id -ErrorAction SilentlyContinue)
}

function Write-Utf8([string]$Path, [string]$Text) {
  [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

function Read-Utf8([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
  return [System.IO.File]::ReadAllText($Path, $utf8)
}

# Every file and folder under a folder, relative, with each file's hash: two equal trees give equal strings.
function Get-Tree([string]$Dir) {
  if (-not (Test-Path -LiteralPath $Dir)) { return '' }
  $base = (Get-Item -LiteralPath $Dir).FullName.TrimEnd('\')
  $lines = @(Get-ChildItem -LiteralPath $Dir -Recurse -Force | ForEach-Object {
      $rel = $_.FullName.Substring($base.Length)
      if ($_.PSIsContainer) { "$rel\" } else { "$rel $((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)" }
    } | Sort-Object)
  return ($lines -join "`n")
}

# A JSON file's field, or '' when the file or the field is missing.
function Get-JsonField([string]$Path, [string]$Field) {
  $text = Read-Utf8 $Path
  if (-not $text) { return '' }
  try { $o = $text | ConvertFrom-Json } catch { return '' }
  $p = $o.PSObject.Properties[$Field]
  if ($p) { return [string]$p.Value }
  return ''
}

$fakeSource = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;

public static class Fake {
    static readonly Encoding Utf8 = new UTF8Encoding(false);

    static string Read(string path, string fallback) {
        return File.Exists(path) ? File.ReadAllText(path, Utf8).Trim() : fallback;
    }

    static void Note(string file, string[] args) {
        StringBuilder b = new StringBuilder("CALL\n");
        foreach (string a in args) b.Append("ARG ").Append(a).Append('\n');
        IDictionary env = Environment.GetEnvironmentVariables();
        List<string> keys = new List<string>();
        foreach (DictionaryEntry entry in env) keys.Add((string)entry.Key);
        keys.Sort(StringComparer.OrdinalIgnoreCase);
        foreach (string k in keys) b.Append("ENV ").Append(k).Append('=').Append((string)env[k]).Append('\n');
        File.AppendAllText(file, b.ToString(), Utf8);
    }

    // As Python's json.dumps: ASCII, with \u escapes.
    static string Json(string s) {
        StringBuilder b = new StringBuilder("\"");
        foreach (char c in s) {
            if (c == '\\') b.Append("\\\\");
            else if (c == '"') b.Append("\\\"");
            else if (c < 0x20 || c > 0x7e) b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    public static int Main(string[] args) {
        string self = Assembly.GetEntryAssembly().Location;
        string dir = Path.GetDirectoryName(self);
        string name = Path.GetFileNameWithoutExtension(self).ToLowerInvariant();
        if (name == "uv") return Uv(self, dir, args);
        if (name == "python") return Python(self, dir, args);
        if (name == "nvidia-smi") return Smi(dir, args);
        Thread.Sleep(120000);  // stemista-render: a child that runs until it is stopped
        return 0;
    }

    // <payload>\bin\uv.exe: notes each call in <payload>\uv.calls and behaves as <payload>\uv.mode says.
    static int Uv(string self, string dir, string[] args) {
        string payload = Path.GetDirectoryName(dir);
        Note(Path.Combine(payload, "uv.calls"), args);
        string mode = Read(Path.Combine(payload, "uv.mode"), "ok");
        if (args.Length == 0 || args[0] != "sync") return 2;
        string extra = "";
        for (int i = 0; i + 1 < args.Length; i++) if (args[i] == "--extra") extra = args[i + 1];
        if (mode == "offline" || (mode == "cuda-offline" && extra == "cuda") || (mode == "cuda-dll-cpu-offline" && extra == "cpu")) {
            Console.Error.WriteLine("error: Failed to fetch: `https://pypi.org/simple/torch/` (dns error: failed to lookup address)");
            return 2;
        }
        string venv = Environment.GetEnvironmentVariable("UV_PROJECT_ENVIRONMENT");
        string scripts = Path.Combine(venv, "Scripts");
        Directory.CreateDirectory(scripts);
        File.Copy(self, Path.Combine(scripts, "python.exe"), true);
        File.WriteAllText(Path.Combine(venv, "build.txt"), extra, Utf8);
        File.WriteAllText(Path.Combine(venv, "mode.txt"), mode, Utf8);
        Console.Error.WriteLine("Installed 120 packages in 3.10s");
        return 0;
    }

    // <venv>\Scripts\python.exe, or any python.exe: the import check, the launcher, or an engine.
    static int Python(string self, string dir, string[] args) {
        string venv = Path.GetDirectoryName(dir);
        string mode = Read(Path.Combine(venv, "mode.txt"), "ok");
        string build = Read(Path.Combine(venv, "build.txt"), "");
        if (args.Length >= 2 && args[0] == "-c") {
            if (mode == "imports") {
                Console.Error.WriteLine("ModuleNotFoundError: No module named 'deno'");
                return 1;
            }
            if (mode == "dll" || ((mode == "cuda-dll" || mode == "cuda-dll-cpu-offline") && build == "cuda")) {
                Console.Error.WriteLine("OSError: [WinError 126] The specified module could not be found. Error loading \"torch\\lib\\c10.dll\" or one of its dependencies.");
                return 1;
            }
            Console.WriteLine("torch 2.15.0 " + build);
            return 0;
        }
        if (args.Length == 3 && args[0] == "-m" && args[1] == "stemista_engine.launch" && args[2] == "install") {
            if (mode == "launch") return 1;
            string support = Path.Combine(Path.Combine(Path.Combine(Environment.GetEnvironmentVariable("USERPROFILE"), "AppData"), "Local"), "Stemista");
            string json = "{\"python\": " + Json(self) + ", \"args\": [\"-m\", \"stemista_engine\"], \"module\": \"stemista_engine\", \"port\": 9882}\n";
            File.WriteAllText(Path.Combine(support, "engine.json"), json, Utf8);
            return 0;
        }
        if (args.Length >= 2 && args[0] == "-m") {
            string child = Path.Combine(dir, "stemista-render.exe");
            if (args[1].StartsWith("stemista_engine") && File.Exists(child)) {
                ProcessStartInfo psi = new ProcessStartInfo(child);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                Process.Start(psi);
            }
            Thread.Sleep(120000);
            return 0;
        }
        return 2;
    }

    // nvidia-smi.exe: prints smi.out beside it and exits with smi.exit.
    static int Smi(string dir, string[] args) {
        File.AppendAllText(Path.Combine(dir, "smi.calls"), string.Join(" ", args) + "\n", Utf8);
        Console.WriteLine(Read(Path.Combine(dir, "smi.out"), ""));
        return int.Parse(Read(Path.Combine(dir, "smi.exit"), "0"));
    }
}
'@

$tmp = Get-LongPath ([System.IO.Path]::GetTempPath())
$root = Join-Path $tmp ("stemista installer test $e " + [guid]::NewGuid().ToString('N').Substring(0, 8))
[void][System.IO.Directory]::CreateDirectory($root)
# CodeDom hands csc.exe its paths in a response file; an ASCII path keeps that simple. The fakes are copied from it.
$fake = Join-Path $tmp ('stemista-fake-' + [guid]::NewGuid().ToString('N') + '.exe')
Add-Type -TypeDefinition $fakeSource -Language CSharp -OutputAssembly $fake -OutputType ConsoleApplication

function New-Fake([string]$Path) {
  [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
  Copy-Item -LiteralPath $fake -Destination $Path -Force
}

try {
  # --- install-bridge.ps1 ----------------------------------------------------------------------------------------
  $bridge = Join-Path $root 'payload\StemistaBridge'
  Write-Utf8 (Join-Path $bridge '__init__.py') "BRIDGE_VERSION = `"test`"`n"
  Write-Utf8 (Join-Path $bridge 'lib\helper.py') "helper = 1`n"

  # A Library.cfg shaped like Live 12.3's, in UTF-8 as Live writes it.
  function New-LivePrefs([string]$AppData, [string]$Live, [string]$ProjectPath, [string]$ProjectName) {
    $value = [System.Security.SecurityElement]::Escape($ProjectPath)
    $project = [System.Security.SecurityElement]::Escape($ProjectName)
    Write-Utf8 (Join-Path $AppData "Ableton\$Live\Preferences\Library.cfg") @"
<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12300" SchemaChangeCount="1" Creator="Ableton Live 12.3.2">
	<ContentLibrary>
		<UserLibrary>
			<LibraryProject Id="0">
				<ProjectLocation />
				<ProjectName Value="$project" />
				<ProjectPath Value="$value" />
			</LibraryProject>
		</UserLibrary>
	</ContentLibrary>
</Ableton>
"@
  }

  function Install-Bridge([string]$UserHome, [string]$Payload = $bridge) {
    return Invoke-Script 'install-bridge.ps1' @('-Bridge', $Payload, '-AppData', (Join-Path $UserHome 'AppData\Roaming'),
      '-Documents', (Join-Path $UserHome 'Documents'), '-LogFile', (Join-Path $UserHome 'bridge.log'))
  }

  function Test-SameAsBridge([string]$Name, [string]$RemoteScripts, [string]$Payload = $bridge) {
    $want = Get-Tree $Payload
    $got = Get-Tree (Join-Path $RemoteScripts 'StemistaBridge')
    Check $Name ($want -eq $got) "$RemoteScripts\StemistaBridge differs from the payload: $got"
  }

  # Two Live 12 prefs folders: one library on another drive whose path has a space and non-ASCII letters, one in
  # Documents; a third Live names the first again, a fourth an unplugged drive, a fifth has a broken Library.cfg.
  $userHome = Join-Path $root "two-lives\Users\Jos$e $n"
  $appData = Join-Path $userHome 'AppData\Roaming'
  $docs = Join-Path $userHome 'Documents'
  $drive = Join-Path $root "two-lives\Sample Drive $l$e\Ableton Stuff"
  [void][System.IO.Directory]::CreateDirectory($drive)
  [void][System.IO.Directory]::CreateDirectory((Join-Path $docs 'Ableton'))
  New-LivePrefs $appData 'Live 12.3.2' "$drive\" 'My User Library'
  New-LivePrefs $appData 'Live 12.2.7' (Join-Path $docs 'Ableton') 'User Library'
  New-LivePrefs $appData 'Live 12.0b20' $drive.Replace('\', '/') 'My User Library'
  New-LivePrefs $appData 'Live 12.1' (Join-Path $root 'two-lives\Unplugged') 'User Library'
  Write-Utf8 (Join-Path $appData 'Ableton\Live 11.3.25\Preferences\Library.cfg') '<Ableton><UserLibrary>'
  Write-Utf8 (Join-Path $docs 'Ableton\User Library\Remote Scripts\AbletonMCP\__init__.py') "mcp`n"
  $r = Install-Bridge $userHome
  Check 'two lives: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Test-SameAsBridge 'two lives: library on another drive' "$drive\My User Library\Remote Scripts"
  Test-SameAsBridge 'two lives: library in Documents' (Join-Path $docs 'Ableton\User Library\Remote Scripts')
  $count = ([regex]::Matches($r.Output, 'installed in')).Count
  Check 'two lives: each library once' ($count -eq 2) "installed $count times: $($r.Output)"
  Check 'two lives: other Remote Scripts untouched' (Test-Path -LiteralPath (Join-Path $docs 'Ableton\User Library\Remote Scripts\AbletonMCP\__init__.py')) 'AbletonMCP is gone'
  Check 'two lives: unplugged drive skipped' (-not (Test-Path -LiteralPath (Join-Path $root 'two-lives\Unplugged'))) 'created the unplugged drive folder'
  Check 'two lives: a broken Library.cfg is skipped' ($r.Output -match 'could not read') $r.Output
  $log = Read-Utf8 (Join-Path $userHome 'bridge.log')
  Check 'two lives: the log keeps the non-ASCII path' ($log.Contains("Sample Drive $l$e")) $log

  # Rerun: same tree, no temp folders, even after a run that stopped halfway.
  $before = Get-Tree (Join-Path $root 'two-lives')
  [void][System.IO.Directory]::CreateDirectory("$drive\My User Library\Remote Scripts\.StemistaBridge.new.123")
  [void][System.IO.Directory]::CreateDirectory("$drive\My User Library\Remote Scripts\.StemistaBridge.old.456")
  Remove-Item -LiteralPath (Join-Path $userHome 'bridge.log')
  $r = Install-Bridge $userHome
  Remove-Item -LiteralPath (Join-Path $userHome 'bridge.log')
  $before = ($before -split "`n" | Where-Object { $_ -notmatch 'bridge\.log' }) -join "`n"
  Check 'rerun: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  $after = Get-Tree (Join-Path $root 'two-lives')
  Check 'rerun: same tree' ($before -eq $after) "before:`n$before`nafter:`n$after"
  $left = @(Get-ChildItem -LiteralPath (Join-Path $root 'two-lives') -Recurse -Force -Directory | Where-Object { $_.Name -like '.StemistaBridge.*' })
  Check 'rerun: no temp folders' ($left.Count -eq 0) (($left | ForEach-Object { $_.FullName }) -join ', ')

  # No prefs at all: the default User Library in Documents, created.
  $userHome = Join-Path $root "no-prefs\Users\new user $l"
  [void][System.IO.Directory]::CreateDirectory($userHome)
  $r = Install-Bridge $userHome
  Check 'no prefs: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Test-SameAsBridge 'no prefs: default library in Documents' (Join-Path $userHome 'Documents\Ableton\User Library\Remote Scripts')

  # A User Library whose folder has brackets, which PowerShell's -Path would read as a wildcard.
  $userHome = Join-Path $root 'brackets\Users\producer'
  $library = Join-Path $root 'brackets\Ableton [2024]'
  [void][System.IO.Directory]::CreateDirectory($library)
  New-LivePrefs (Join-Path $userHome 'AppData\Roaming') 'Live 12.3.2' $library 'User Library'
  $r = Install-Bridge $userHome
  Check 'brackets: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Test-SameAsBridge 'brackets: installed' (Join-Path $library 'User Library\Remote Scripts')

  # An older StemistaBridge with an extra file is replaced, not merged; bytecode never ships.
  $userHome = Join-Path $root 'upgrade\Users\producer'
  $old = Join-Path $userHome 'Documents\Ableton\User Library\Remote Scripts\StemistaBridge'
  Write-Utf8 (Join-Path $old '__init__.py') "BRIDGE_VERSION = `"old`"`n"
  Write-Utf8 (Join-Path $old 'removed_in_new_version.py') "stale`n"
  Write-Utf8 (Join-Path $old '__pycache__\__init__.cpython-311.pyc') "stale`n"
  $r = Install-Bridge $userHome
  Check 'upgrade: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Test-SameAsBridge 'upgrade: old copy replaced' (Split-Path -Parent $old)

  # The payload's bytecode never reaches a User Library.
  $dirty = Join-Path $root 'dirty\StemistaBridge'
  Write-Utf8 (Join-Path $dirty '__init__.py') "BRIDGE_VERSION = `"test`"`n"
  Write-Utf8 (Join-Path $dirty '__pycache__\__init__.cpython-312.pyc') "stale`n"
  $userHome = Join-Path $root 'dirty\Users\producer'
  $r = Install-Bridge $userHome $dirty
  $got = Join-Path $userHome 'Documents\Ableton\User Library\Remote Scripts\StemistaBridge'
  Check 'bytecode: left out' ((Test-Path -LiteralPath (Join-Path $got '__init__.py')) -and -not (Test-Path -LiteralPath (Join-Path $got '__pycache__'))) (Get-Tree $got)

  # No bridge payload: fails instead of installing nothing.
  $r = Install-Bridge (Join-Path $root 'missing\Users\producer') (Join-Path $root 'missing\StemistaBridge')
  Check 'missing payload: fails' ($r.Code -ne 0) 'exit 0'

  # --- install-engine.ps1 ----------------------------------------------------------------------------------------
  # An engine payload whose bin\uv.exe is the fake, with a path that has spaces and non-ASCII letters, like
  # C:\Program Files\Stemista\engine with an unusual drive name.
  function New-Payload([string]$Dir, [string]$Mode = 'ok') {
    Write-Utf8 (Join-Path $Dir 'pyproject.toml') "[project]`n"
    Write-Utf8 (Join-Path $Dir 'uv.lock') "version = 1`n"
    New-Fake (Join-Path $Dir 'bin\uv.exe')
    Write-Utf8 (Join-Path $Dir 'uv.mode') $Mode
    return $Dir
  }
  function Set-Mode([string]$Payload, [string]$Mode) {
    Write-Utf8 (Join-Path $Payload 'uv.mode') $Mode
    if (Test-Path -LiteralPath (Join-Path $Payload 'uv.calls')) { Remove-Item -LiteralPath (Join-Path $Payload 'uv.calls') }
  }
  function Get-Calls([string]$Payload) {
    $file = Join-Path $Payload 'uv.calls'
    if (-not (Test-Path -LiteralPath $file)) { return }
    $call = $null
    foreach ($line in [System.IO.File]::ReadAllLines($file, $utf8)) {
      if ($line -eq 'CALL') {
        if ($call) { $call }
        $call = [pscustomobject]@{ Args = New-Object System.Collections.Generic.List[string]; Env = @{} }
      } elseif ($line.StartsWith('ARG ')) {
        $call.Args.Add($line.Substring(4))
      } elseif ($line.StartsWith('ENV ')) {
        $kv = $line.Substring(4)
        $i = $kv.IndexOf('=')
        if ($i -gt 0) { $call.Env[$kv.Substring(0, $i)] = $kv.Substring($i + 1) }
      }
    }
    if ($call) { $call }
  }
  # A fake nvidia-smi.exe that prints `Out` and exits with `Code`.
  function New-Smi([string]$Dir, [string]$Out, [int]$Code = 0) {
    New-Fake (Join-Path $Dir 'nvidia-smi.exe')
    Write-Utf8 (Join-Path $Dir 'smi.out') $Out
    Write-Utf8 (Join-Path $Dir 'smi.exit') "$Code"
    return (Join-Path $Dir 'nvidia-smi.exe')
  }
  # install-engine.ps1 as Setup runs it, with variables of the caller's that must not reach uv or Python.
  function Install-Engine([string]$UserHome, [string]$Payload, [string]$Smi = 'none') {
    [void][System.IO.Directory]::CreateDirectory($UserHome)
    return Invoke-Script 'install-engine.ps1' @('-Engine', $Payload, '-UserHome', $UserHome) @{
      STEMISTA_INSTALL_NVIDIA_SMI = $Smi
      VIRTUAL_ENV = 'C:\leaked\venv'
      PYTHONPATH = 'C:\leaked\lib'
      PYTHONHOME = 'C:\leaked'
      UV_INDEX_URL = 'https://leaked.invalid/simple'
      CONDA_PREFIX = 'C:\leaked\conda'
    }
  }
  function Get-Support([string]$UserHome) { return (Join-Path $UserHome 'AppData\Local\Stemista') }

  $payload = New-Payload (Join-Path $root "Program Files $l\Stemista\engine")

  $userHome = Join-Path $root "engine\Users\Jos$e $n"
  $support = Get-Support $userHome
  $json = Join-Path $support 'engine.json'
  $r = Install-Engine $userHome $payload
  Check 'engine: set up, exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  $python = Get-JsonField $json 'python'
  $venvPython = Join-Path $support 'engine-venv\Scripts\python.exe'
  Check "engine: engine.json names the environment's Python" (($python -eq $venvPython) -and (Test-Path -LiteralPath $python)) (Read-Utf8 $json)
  Check 'engine: engine.json says port 9882' ((Get-JsonField $json 'port') -eq '9882') (Read-Utf8 $json)
  $calls = @(Get-Calls $payload)
  Check 'engine: one uv call' ($calls.Count -eq 1) "$($calls.Count) calls"
  $want = @('sync', '--project', $payload, '--frozen', '--no-dev', '--python', '3.12', '--extra', 'cpu') -join '|'
  $got = if ($calls.Count) { $calls[0].Args -join '|' } else { '' }
  Check "engine: uv sync of the payload's lock, frozen, no dev tools, Python 3.12, the CPU build" ($got -eq $want) "got $got"
  $wantEnv = [ordered]@{
    UV_PROJECT_ENVIRONMENT = (Join-Path $support 'engine-venv')
    UV_PYTHON_INSTALL_DIR = (Join-Path $support 'python')
    UV_CACHE_DIR = (Join-Path $support 'Cache\uv')
    UV_PYTHON_PREFERENCE = 'only-managed'
    UV_NO_CONFIG = '1'
    USERPROFILE = $userHome
  }
  foreach ($k in $wantEnv.Keys) {
    $value = if ($calls.Count -and $calls[0].Env.ContainsKey($k)) { $calls[0].Env[$k] } else { '<unset>' }
    Check "engine: uv runs with $k" ($value -eq $wantEnv[$k]) "got $value"
  }
  foreach ($k in @('VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONHOME', 'UV_INDEX_URL', 'CONDA_PREFIX')) {
    Check "engine: $k does not reach uv" ($calls.Count -and -not $calls[0].Env.ContainsKey($k)) 'it does'
  }
  Check 'engine: uv keeps the system environment' ($calls.Count -and $calls[0].Env.ContainsKey('SystemRoot')) 'no SystemRoot'
  $log = Read-Utf8 (Join-Path $support 'Logs\install.log')
  Check 'engine: logs in AppData\Local\Stemista\Logs' ($log.Contains("set up: $json (cpu build)")) $log
  Check 'engine: no engine.json.previous left' (-not (Test-Path -LiteralPath "$json.previous")) 'left'

  # An NVIDIA GPU with a recent driver: the CUDA build.
  $smiDir = Join-Path $root 'smi'
  $userHome = Join-Path $root 'engine\Users\gpu'
  $support = Get-Support $userHome
  $smi = New-Smi $smiDir 'NVIDIA GeForce RTX 4070, 566.36, 8.9'
  Set-Mode $payload 'ok'
  $r = Install-Engine $userHome $payload $smi
  $calls = @(Get-Calls $payload)
  Check 'gpu: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Check 'gpu: one uv sync, of the CUDA build' (($calls.Count -eq 1) -and ($calls[0].Args -join ' ').EndsWith('--extra cuda')) (($calls | ForEach-Object { $_.Args -join ' ' }) -join '; ')
  Check 'gpu: asks nvidia-smi for name, driver and compute capability' ((Read-Utf8 (Join-Path $smiDir 'smi.calls')) -match '--query-gpu=name,driver_version,compute_cap') (Read-Utf8 (Join-Path $smiDir 'smi.calls'))
  Check 'gpu: logs the CUDA build' ((Read-Utf8 (Join-Path $support 'Logs\install.log')).Contains('(cuda build)')) (Read-Utf8 (Join-Path $support 'Logs\install.log'))

  # The CUDA download fails halfway: the CPU build instead, and the engine works.
  $userHome = Join-Path $root 'engine\Users\gpu-offline'
  $support = Get-Support $userHome
  Set-Mode $payload 'cuda-offline'
  $r = Install-Engine $userHome $payload $smi
  $calls = @(Get-Calls $payload)
  Check 'cuda download fails: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  $order = ($calls | ForEach-Object { $_.Args[$_.Args.Count - 1] }) -join ','
  Check 'cuda download fails: CUDA, then CPU' ($order -eq 'cuda,cpu') $order
  Check 'cuda download fails: engine.json works' ((Get-JsonField (Join-Path $support 'engine.json') 'python') -and -not (Get-JsonField (Join-Path $support 'engine.json') 'error')) (Read-Utf8 (Join-Path $support 'engine.json'))
  Check 'cuda download fails: logs the CPU build' ((Read-Utf8 (Join-Path $support 'Logs\install.log')).Contains('(cpu build)')) ''

  # The CUDA build installs but torch does not load: the CPU build instead.
  $userHome = Join-Path $root 'engine\Users\gpu-dll'
  $support = Get-Support $userHome
  Set-Mode $payload 'cuda-dll'
  $r = Install-Engine $userHome $payload $smi
  $calls = @(Get-Calls $payload)
  $order = ($calls | ForEach-Object { $_.Args[$_.Args.Count - 1] }) -join ','
  Check 'cuda does not load: exit 0, CUDA then CPU' (($r.Code -eq 0) -and ($order -eq 'cuda,cpu')) "exit $($r.Code), $order"

  # An upgrade on that PC, offline after the CUDA download: the CUDA build replaces the working CPU one in the same
  # environment but does not load, and the CPU build cannot download. The engine.json from before names that
  # environment, which no longer imports, so it must not come back: engine.json says why instead.
  $userHome = Join-Path $root 'engine\Users\gpu-dll-offline'
  $support = Get-Support $userHome
  $json = Join-Path $support 'engine.json'
  Set-Mode $payload 'ok'
  $r = Install-Engine $userHome $payload
  Check 'broken upgrade: first a working engine' (($r.Code -eq 0) -and (Get-JsonField $json 'python')) (Read-Utf8 $json)
  Set-Mode $payload 'cuda-dll-cpu-offline'
  $r = Install-Engine $userHome $payload $smi
  $order = (@(Get-Calls $payload) | ForEach-Object { $_.Args[$_.Args.Count - 1] }) -join ','
  Check 'broken upgrade: CUDA, then CPU, then exit 1' (($r.Code -eq 1) -and ($order -eq 'cuda,cpu')) "exit $($r.Code), $order"
  Check "broken upgrade: engine.json no longer names the environment that does not import" (-not (Get-JsonField $json 'python')) (Read-Utf8 $json)
  Check 'broken upgrade: engine.json says to run the installer again online' ((Get-JsonField $json 'error') -match 'could not download.*internet.*installer again') (Read-Utf8 $json)
  Check 'broken upgrade: no engine.json.previous left' (-not (Test-Path -LiteralPath "$json.previous")) 'left'

  # GPUs the CUDA build cannot use: an old driver, an old card, an nvidia-smi that fails. The second line of a
  # two-GPU PC can still be the one.
  $cases = @(
    @{ Name = 'old driver'; Out = 'NVIDIA GeForce GTX 1060, 472.12, 6.1'; Code = 0; Want = 'cpu' },
    @{ Name = 'Kepler card'; Out = 'Quadro K4000, 528.49, 3.0'; Code = 0; Want = 'cpu' },
    @{ Name = 'nvidia-smi fails'; Out = 'NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.'; Code = 9; Want = 'cpu' },
    @{ Name = 'two GPUs, the second usable'; Out = "Quadro K4000, 566.36, 3.0`r`nNVIDIA GeForce RTX 3060, 566.36, 8.6"; Code = 0; Want = 'cuda' }
  )
  foreach ($c in $cases) {
    $smi = New-Smi (Join-Path $root "smi-$($c.Code)-$($c.Want)-$([guid]::NewGuid().ToString('N').Substring(0, 6))") $c.Out $c.Code
    Set-Mode $payload 'ok'
    $r = Install-Engine (Join-Path $root "engine\Users\$($c.Name)") $payload $smi
    $calls = @(Get-Calls $payload)
    $order = ($calls | ForEach-Object { $_.Args[$_.Args.Count - 1] }) -join ','
    Check "$($c.Name): the $($c.Want) build" (($r.Code -eq 0) -and ($order -eq $c.Want)) "exit $($r.Code), $order"
  }

  # Offline: the install goes on, and engine.json says why, for the plug-in to show.
  $userHome = Join-Path $root "engine\Users\offline $l"
  $support = Get-Support $userHome
  $json = Join-Path $support 'engine.json'
  Set-Mode $payload 'offline'
  $r = Install-Engine $userHome $payload
  Check 'offline: exit 1' ($r.Code -eq 1) "exit $($r.Code): $($r.Output)"
  $why = Get-JsonField $json 'error'
  Check 'offline: engine.json says to run the installer again online' ($why -match 'could not download.*internet.*installer again') (Read-Utf8 $json)
  Check 'offline: engine.json names no Python' (-not (Get-JsonField $json 'python')) (Read-Utf8 $json)
  Check "offline: uv's words in install.log" ((Read-Utf8 (Join-Path $support 'Logs\install.log')).Contains('dns error')) ''
  Check 'offline: engine.json is plain UTF-8 JSON' ((Read-Utf8 $json).StartsWith('{')) 'it starts with something else'

  # Back online: the next install replaces the error with a working engine.json.
  Set-Mode $payload 'ok'
  $r = Install-Engine $userHome $payload
  Check 'online again: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Check 'online again: engine.json works' ((Get-JsonField $json 'python') -and -not (Get-JsonField $json 'error')) (Read-Utf8 $json)

  # Offline over a working engine (an upgrade): the engine.json that works comes back as it was.
  $before = Read-Utf8 $json
  Set-Mode $payload 'offline'
  $r = Install-Engine $userHome $payload
  Check 'offline upgrade: exit 1' ($r.Code -eq 1) "exit $($r.Code)"
  Check 'offline upgrade: the working engine.json stays' ((Read-Utf8 $json) -eq $before) (Read-Utf8 $json)
  Check 'offline upgrade: no engine.json.previous left' (-not (Test-Path -LiteralPath "$json.previous")) 'left'

  # The environment does not import, or torch's native libraries do not load, or the launcher fails.
  $cases = @(
    @{ Mode = 'imports'; Want = 'environment is incomplete' },
    @{ Mode = 'dll'; Want = 'Visual C\+\+ Redistributable' },
    @{ Mode = 'launch'; Want = 'could not write its settings' }
  )
  foreach ($c in $cases) {
    $userHome = Join-Path $root "engine\Users\broken-$($c.Mode)"
    Set-Mode $payload $c.Mode
    $r = Install-Engine $userHome $payload
    $why = Get-JsonField (Join-Path (Get-Support $userHome) 'engine.json') 'error'
    Check "$($c.Mode) fails: exit 1, engine.json says why" (($r.Code -eq 1) -and ($why -match $c.Want)) "exit $($r.Code): $why"
  }

  # No payload: nothing written.
  $userHome = Join-Path $root 'engine\Users\nopayload'
  $r = Install-Engine $userHome (Join-Path $root 'engine\missing')
  Check 'no engine payload: exit 1' ($r.Code -eq 1) "exit $($r.Code)"
  Check 'no engine payload: no engine.json' (-not (Test-Path -LiteralPath (Join-Path (Get-Support $userHome) 'engine.json'))) 'written'

  # --- stop-engine.ps1 -------------------------------------------------------------------------------------------
  # An engine of this environment (with a stemista-render child) and a worker of the uv-managed Python stop before
  # uv runs; a python.exe -m stemista_engine anywhere else keeps running.
  $userHome = Join-Path $root "engine\Users\running $e"
  $support = Get-Support $userHome
  Set-Mode $payload 'ok'
  $r = Install-Engine $userHome $payload
  $venvPython = Join-Path $support 'engine-venv\Scripts\python.exe'
  New-Fake (Join-Path $support 'engine-venv\Scripts\stemista-render.exe')
  $managed = Join-Path $support 'python\cpython-3.12.12-windows-x86_64-none\python.exe'
  New-Fake $managed
  $decoy = Join-Path $root 'decoy\python.exe'
  New-Fake $decoy
  $mine = Start-Fake $venvPython @('-m', 'stemista_engine')
  $worker = Start-Fake $managed @('-m', 'stemista_engine.worker', '--job', 'x')
  $other = Start-Fake $decoy @('-m', 'stemista_engine')
  Start-Sleep -Seconds 2
  # Not every child: Windows gives each console program a conhost.exe.
  $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($mine.Id) AND Name = 'stemista-render.exe'")
  Check 'running engine: has its stemista-render child' ($children.Count -eq 1) "$($children.Count) children"
  $r = Install-Engine $userHome $payload
  Start-Sleep -Milliseconds 500
  Check 'running engine: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Check 'running engine: stopped' (-not (Test-Running $mine.Id)) "pid $($mine.Id) still runs"
  Check "running engine: its child stopped too" (@($children | Where-Object { Test-Running $_.ProcessId }).Count -eq 0) 'stemista-render still runs'
  Check 'running engine: the worker of the managed Python stopped' (-not (Test-Running $worker.Id)) "pid $($worker.Id) still runs"
  Check 'running engine: another python -m stemista_engine untouched' (Test-Running $other.Id) 'the decoy was stopped'
  Check 'running engine: logged' ((Read-Utf8 (Join-Path $support 'Logs\install.log')).Contains('stopping the engine')) ''

  # Setup's own call, elevated, without -Support: every user's installed engine stops.
  $otherHome = Join-Path $root "engine\Users\other $n"
  $otherPython = Join-Path (Get-Support $otherHome) 'engine-venv\Scripts\python.exe'
  New-Fake $otherPython
  $theirs = Start-Fake $otherPython @('-m', 'stemista_engine')
  $notEngine = Start-Fake $otherPython @('-m', 'http.server')
  Start-Sleep -Seconds 1
  $r = Invoke-Script 'stop-engine.ps1' @()
  Start-Sleep -Milliseconds 500
  Check 'stop-engine: exit 0' ($r.Code -eq 0) "exit $($r.Code): $($r.Output)"
  Check "stop-engine: another user's engine stopped" (-not (Test-Running $theirs.Id)) "pid $($theirs.Id) still runs"
  Check 'stop-engine: another module of that Python untouched' (Test-Running $notEngine.Id) 'stopped'
  Check 'stop-engine: the decoy untouched' (Test-Running $other.Id) 'stopped'
} finally {
  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'stemista-render.exe' OR Name = 'nvidia-smi.exe' OR Name = 'uv.exe'")) {
    if ([string]$p.ExecutablePath -and ([string]$p.ExecutablePath).StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
  Start-Sleep -Milliseconds 500
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $fake -Force -ErrorAction SilentlyContinue
}

if ($script:failed) { [Console]::Out.WriteLine('installer script tests FAILED'); exit 1 }
[Console]::Out.WriteLine('installer script tests passed')
exit 0
