# Usage: install-bridge.ps1 [-Bridge <bridge folder>] [-AppData <roaming AppData>] [-Documents <Documents folder>]
#                           [-LogFile <log>]
#
# Copies StemistaBridge into <User Library>\Remote Scripts\ for every Ableton Live the user has opened. Ableton's KB
# puts user Remote Scripts there since Live 10.1.13, and that folder survives Live upgrades. Each Live names its User
# Library in %APPDATA%\Ableton\Live *\Preferences\Library.cfg. With no Library.cfg that names one (Live never
# opened), the default <Documents>\Ableton\User Library is used, where Live creates it: the Documents known folder,
# which follows a OneDrive redirection.
#
# The installer runs it as the user who started Setup (not elevated), so the copies belong to that user. The tests
# pass a fake AppData and Documents. Rerunning converges to the same tree. Exits 1 when no User Library got the
# bridge. Logs to stdout and to the engine's install log, %USERPROFILE%\AppData\Local\Stemista\Logs\install.log.
# This file stays ASCII: Windows PowerShell 5.1 reads a .ps1 without a BOM in the ANSI code page.
param(
  [string]$Bridge = (Join-Path (Split-Path -Parent $PSScriptRoot) 'StemistaBridge'),
  [string]$AppData = $env:APPDATA,
  [string]$Documents = [Environment]::GetFolderPath('MyDocuments'),
  [string]$LogFile = (Join-Path $env:USERPROFILE 'AppData\Local\Stemista\Logs\install.log')
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

# Started from PowerShell 7, directly or through another program, Windows PowerShell inherits PowerShell 7's module
# path and cannot load its own modules (Get-CimInstance fails). Its own folders, then.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @((Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'), (Join-Path $PSHOME 'Modules')) -join ';'
}
$name = 'StemistaBridge'
$utf8 = New-Object System.Text.UTF8Encoding $false

# Never Write-Output: inside a function that would join the function's result.
function Write-Log([string]$Message) {
  [Console]::Out.WriteLine("Stemista bridge: $Message")
  if (-not $LogFile) { return }
  try {
    $dir = Split-Path -Parent $LogFile
    [void][System.IO.Directory]::CreateDirectory($dir)
    [System.IO.File]::AppendAllText($LogFile, "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') bridge: $Message`r`n", $utf8)
  } catch { }
}

# The value of UserLibrary/LibraryProject/<field>@Value in a Library.cfg, or ''.
function Get-CfgValue([xml]$Cfg, [string]$Field) {
  $node = $Cfg.SelectSingleNode("//UserLibrary/LibraryProject/$Field/@Value")
  if ($node) { return [string]$node.Value }
  return ''
}

function Read-Cfg([string]$Path) {
  $doc = New-Object System.Xml.XmlDocument
  $doc.XmlResolver = $null
  # A stream, not a file name: XmlDocument.Load(string) reads its argument as a URI, and '#' or '%' in a folder
  # name would change it. The XML declaration (or a BOM) gives the encoding.
  $stream = [System.IO.File]::OpenRead($Path)
  try { $doc.Load($stream) } finally { $stream.Dispose() }
  return $doc
}

# A folder as Windows compares it: full, backslashes, no trailing separator.
function Get-Normalized([string]$Path) {
  return [System.IO.Path]::GetFullPath($Path.Replace('/', '\')).TrimEnd('\')
}

# Each User Library once.
function Get-Libraries {
  $found = New-Object System.Collections.Generic.List[string]
  $prefs = if ($AppData) { Join-Path $AppData 'Ableton' } else { '' }
  if ($prefs -and (Test-Path -LiteralPath $prefs -PathType Container)) {
    foreach ($live in @(Get-ChildItem -LiteralPath $prefs -Directory | Where-Object { $_.Name -like 'Live *' } | Sort-Object Name)) {
      $cfg = Join-Path $live.FullName 'Preferences\Library.cfg'
      if (-not (Test-Path -LiteralPath $cfg -PathType Leaf)) { continue }
      try {
        $doc = Read-Cfg $cfg
      } catch {
        Write-Log "could not read ${cfg}: $($_.Exception.Message)"
        continue
      }
      $path = Get-CfgValue $doc 'ProjectPath'
      $project = Get-CfgValue $doc 'ProjectName'
      if (-not $path -or -not $project) {
        Write-Log "no User Library in $cfg"
        continue
      }
      $path = Get-Normalized $path
      if (-not (Test-Path -LiteralPath $path -PathType Container)) {
        # An unplugged drive: creating the folder here would leave a stray copy where the drive was.
        Write-Log "skipping $path\$project from ${cfg}: $path does not exist"
        continue
      }
      $library = Join-Path $path $project
      $seen = $false
      foreach ($f in $found) { if ([string]::Equals($f, $library, [StringComparison]::OrdinalIgnoreCase)) { $seen = $true } }
      if (-not $seen) { $found.Add($library) }
    }
  }
  if ($found.Count -eq 0) {
    if (-not $Documents) { throw 'no Documents folder' }
    $found.Add((Join-Path (Get-Normalized $Documents) 'Ableton\User Library'))
  }
  return $found
}

function Install-Into([string]$Library) {
  $scripts = Join-Path $Library 'Remote Scripts'
  $new = Join-Path $scripts ".$name.new.$PID"
  $old = Join-Path $scripts ".$name.old.$PID"
  $target = Join-Path $scripts $name
  # Not New-Item -Path, which reads [ and ] in a folder name as a wildcard.
  [void][System.IO.Directory]::CreateDirectory($scripts)
  # Leftovers of a run that stopped halfway.
  foreach ($stale in @(Get-ChildItem -LiteralPath $scripts -Directory -Force | Where-Object { $_.Name -like ".$name.new.*" -or $_.Name -like ".$name.old.*" })) {
    Remove-Item -LiteralPath $stale.FullName -Recurse -Force
  }
  Copy-Item -LiteralPath $Bridge -Destination $new -Recurse -Force
  # Bytecode beside the source: Live compiles its own.
  foreach ($cache in @(Get-ChildItem -LiteralPath $new -Directory -Recurse -Force -Filter '__pycache__')) {
    if (Test-Path -LiteralPath $cache.FullName) { Remove-Item -LiteralPath $cache.FullName -Recurse -Force }
  }
  # A folder cannot be renamed over another, so the old copy steps aside first. Live reads Remote Scripts only at
  # startup, and a stop between the two renames leaves a state the next run repairs.
  if (Test-Path -LiteralPath $target) {
    Rename-Item -LiteralPath $target -NewName (Split-Path -Leaf $old)
  }
  Rename-Item -LiteralPath $new -NewName $name
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
}

if (-not (Test-Path -LiteralPath (Join-Path $Bridge '__init__.py') -PathType Leaf)) {
  Write-Log "no bridge at $Bridge"
  exit 1
}
$Bridge = Get-Normalized $Bridge

try {
  $libraries = @(Get-Libraries)
} catch {
  Write-Log "could not find a User Library: $($_.Exception.Message)"
  exit 1
}

$installed = 0
foreach ($library in $libraries) {
  try {
    Install-Into $library
    Write-Log "installed in $library\Remote Scripts\$name"
    $installed++
  } catch {
    Write-Log "could not install in $library\Remote Scripts: $($_.Exception.Message)"
  }
}

if ($installed -eq 0) {
  Write-Log 'no User Library got the bridge'
  exit 1
}
exit 0
