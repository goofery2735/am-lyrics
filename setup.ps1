# am-lyrics setup: puts the lyrics mod where Apple Music's Windhawk loader looks for it.
# Run it through SETUP.bat. Running it again updates an existing install.
# -Quiet skips the last step (clipboard and opening Windhawk), for updates and testing.
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }

Say ''
Say 'am-lyrics setup' 'Cyan'
Say ''

# 1. What it needs: Apple Music (from the Microsoft Store) and Windhawk.
$apple = Get-AppxPackage -Name 'AppleInc.AppleMusicWin' -ErrorAction SilentlyContinue
if (-not $apple) {
    Say 'Apple Music is not installed. Get it from the Microsoft Store first, then run SETUP.bat again.' 'Yellow'
    Start-Process 'ms-windows-store://pdp/?ProductId=9PFHDD62MXS1'
    exit 1
}
$windhawk = @("$env:ProgramFiles\Windhawk\windhawk.exe", "${env:ProgramFiles(x86)}\Windhawk\windhawk.exe") |
    Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $windhawk) {
    Say 'Windhawk is not installed. Its website is opening: install it, then run SETUP.bat again.' 'Yellow'
    Start-Process 'https://windhawk.net/'
    exit 1
}

# 2. The mod's folder: %PUBLIC%\AMLyrics. Apple Music can read it, and it is locked so that
# only you, Windows itself and administrators can change what Apple Music loads from it.
$public = if ($env:PUBLIC) { $env:PUBLIC } else { 'C:\Users\Public' }
$folder = Join-Path $public 'AMLyrics'
New-Item -ItemType Directory -Force $folder | Out-Null
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $folder /inheritance:r /grant:r "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not set who may change $folder (icacls exit code $LASTEXITCODE)." }
Say "Folder ready: $folder" 'Green'

# 3. The lyrics page. Copied in beside the old one, then swapped in, so Apple Music never
# sees half a page.
$stamp = Get-Date -Format 'yyyyMMddHHmmss'
$newPage = Join-Path $folder 'page.new'
$oldPage = Join-Path $folder 'page.old'
$livePage = Join-Path $folder 'page'
foreach ($path in @($newPage, $oldPage)) { if (Test-Path $path) { Remove-Item -Recurse -Force $path } }
Copy-Item -Recurse (Join-Path $here 'page') $newPage
$index = Join-Path $newPage 'index.html'
$html = [System.IO.File]::ReadAllText($index).Replace('__V__', $stamp)
[System.IO.File]::WriteAllText($index, $html, (New-Object System.Text.UTF8Encoding $false))
if (Test-Path $livePage) { Rename-Item $livePage 'page.old' }
Rename-Item $newPage 'page'
if (Test-Path $oldPage) { Remove-Item -Recurse -Force $oldPage -ErrorAction SilentlyContinue }
Say 'Lyrics page installed.' 'Green'

# 4. The mod itself. Same trick: copy, then rename. A running Apple Music swaps it in by itself.
$dll = Join-Path $here 'dist\amlyrics.dll'
if (-not (Test-Path $dll)) { throw "dist\amlyrics.dll is missing from the download." }
Copy-Item $dll (Join-Path $folder 'amlyrics.dll.tmp') -Force
Move-Item -Force (Join-Path $folder 'amlyrics.dll.tmp') (Join-Path $folder 'amlyrics.dll')
Say 'Mod installed.' 'Green'

# 5. The Windhawk part, which Windhawk only lets you add yourself.
if ($Quiet) { Say 'Done.' 'Green'; exit 0 }
$loader = Join-Path $here 'loader\amlyrics-loader.wh.cpp'
Get-Content -Raw $loader | Set-Clipboard
Say ''
Say 'Last step, once only (skip it if you did it before):' 'Cyan'
Say '  1. Windhawk is opening. Click "Create a New Mod".'
Say '  2. In the editor, select everything (Ctrl+A) and paste (Ctrl+V).'
Say '     The mod code is already copied for you.'
Say '  3. Click "Compile Mod", then "Exit Editing Mode".'
Say '  4. Open Apple Music, play a song and open its lyrics.'
Say ''
Say "If the clipboard got overwritten, the code is in: $loader"
Start-Process $windhawk
