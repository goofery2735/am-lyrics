# am-lyrics setup: builds the mod from this folder's source with Windhawk's own compiler and
# puts it where the Windhawk part (loader\amlyrics-loader.wh.cpp) loads it from.
# Run it through SETUP.bat. Running it again updates an existing install.
# -Quiet skips the last step (clipboard and opening Windhawk), for updates and testing.
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Stop-Setup($text) { Say $text 'Yellow'; exit 1 }

Say ''
Say 'am-lyrics setup' 'Cyan'
Say ''

# 1. What it needs: Apple Music from the Microsoft Store (the usual x64 version) and Windhawk.
$apple = Get-AppxPackage -Name 'AppleInc.AppleMusicWin' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $apple) {
    Start-Process 'ms-windows-store://pdp/?ProductId=9PFHDD62MXS1'
    Stop-Setup 'Apple Music is not installed. The Microsoft Store is opening: install it, then run SETUP.bat again.'
}
if ("$($apple.Architecture)" -ne 'X64') {
    Stop-Setup "This Apple Music is the $($apple.Architecture) version. am-lyrics only works with the usual x64 version for now."
}

function Find-Windhawk {
    $places = @()
    foreach ($key in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                     'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
                     'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*') {
        Get-ItemProperty $key -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like 'Windhawk*' -and $_.InstallLocation } |
            ForEach-Object { $places += $_.InstallLocation }
    }
    $places += "$env:ProgramFiles\Windhawk"
    Get-Process windhawk -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Path) { $places += (Split-Path -Parent $_.Path) }
    }
    foreach ($place in $places) {
        if ($place -and (Test-Path (Join-Path $place 'windhawk.exe'))) { return $place.TrimEnd('\') }
    }
    return $null
}
$windhawk = Find-Windhawk
if (-not $windhawk) {
    Start-Process 'https://windhawk.net/'
    Stop-Setup 'Windhawk was not found. Its website is opening: install it, then run SETUP.bat again. (A portable Windhawk works too if it is running.)'
}
$compiler = Join-Path $windhawk 'Compiler\bin\clang++.exe'
if (-not (Test-Path $compiler)) { Stop-Setup "Windhawk's compiler is missing ($compiler). Update or reinstall Windhawk, then run SETUP.bat again." }

# 2. Build the mod from the source in src\, so what runs inside Apple Music is exactly the
# code in this folder. Takes about half a minute.
Say 'Building the mod (about 30 seconds)...'
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("am-lyrics-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
$built = Join-Path $work 'amlyrics.dll'
$arguments = @('-target', 'x86_64-w64-mingw32', '-std=c++23', '-O2', '-shared', '-static',
    '-DUNICODE', '-D_UNICODE', '-DWINVER=0x0A00', '-D_WIN32_WINNT=0x0A00', '-DNTDDI_VERSION=0x0A000008',
    '-Wno-deprecated-declarations', '-o', $built, (Join-Path $here 'src\amlyrics.cpp'),
    '-lole32', '-loleaut32', '-lruntimeobject', '-lwindowsapp', '-luser32', '-lkernel32')
$ErrorActionPreference = 'Continue'
$output = & $compiler @arguments 2>&1
$exit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($exit -ne 0 -or -not (Test-Path $built)) {
    $output | Select-Object -Last 15 | ForEach-Object { Say "  $_" 'DarkGray' }
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
    Stop-Setup 'Building the mod failed (see above). Updating Windhawk usually fixes this.'
}
Say 'Mod built.' 'Green'

# 3. The mod's folder: %PUBLIC%\AMLyrics, a place Apple Music can read. It is made yours and
# locked so only you, Windows itself and administrators can change it; the Windhawk part
# refuses to load anything from it that belongs to another account.
$public = if ($env:PUBLIC) { $env:PUBLIC } else { 'C:\Users\Public' }
$folder = Join-Path $public 'AMLyrics'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($me, 'S-1-5-18', 'S-1-5-32-544')
# True when only you, Windows and administrators own it and may use it.
function Test-Locked($path) {
    try {
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
        $acl = Get-Acl -LiteralPath $path
        $sid = [System.Security.Principal.SecurityIdentifier]
        if ($trusted -notcontains $acl.GetOwner($sid).Value) { return $false }
        if (-not $acl.AreAccessRulesProtected) { return $false }
        foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
            if ($trusted -notcontains $rule.IdentityReference.Value) { return $false }
        }
        return $true
    } catch { return $false }
}
# A folder somebody else could have prepared is not repaired but set aside, whole, and a new
# one is made: permissions they gave themselves would otherwise live on inside it.
if ((Test-Path -LiteralPath $folder) -and -not (Test-Locked $folder)) {
    $aside = "$folder.old-$(Get-Date -Format 'yyyyMMddHHmmss')"
    try { Rename-Item -LiteralPath $folder (Split-Path -Leaf $aside) }
    catch { Stop-Setup "$folder can be changed by other accounts on this PC and could not be moved out of the way. Close Apple Music and run SETUP.bat again. If that does not help, ask an administrator to delete the folder." }
    Say "The old folder could be changed by other accounts, so it was set aside: $aside" 'Yellow'
}
New-Item -ItemType Directory -Force $folder | Out-Null
& icacls $folder /setowner "*$me" | Out-Null
if ($LASTEXITCODE -ne 0) {
    Stop-Setup "$folder belongs to another account on this PC. Ask them (or an administrator) to delete it, then run SETUP.bat again."
}
& icacls $folder /inheritance:r /grant:r "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not lock $folder (icacls exit code $LASTEXITCODE)." }
if (-not (Test-Locked $folder)) { Stop-Setup "Could not lock $folder. Run SETUP.bat again." }
# Everything inside follows the folder's own permissions, whatever it had before.
if (Get-ChildItem -LiteralPath $folder -Force | Select-Object -First 1) { & icacls "$folder\*" /reset /T /C /Q | Out-Null }
Say "Folder ready: $folder" 'Green'

# 4. The lyrics page. Copied in beside the old one, then swapped in, so Apple Music never
# sees half a page. If the swap fails, the old page is put back.
$stamp = Get-Date -Format 'yyyyMMddHHmmss'
$newPage = Join-Path $folder 'page.new'
$oldPage = Join-Path $folder 'page.old'
$livePage = Join-Path $folder 'page'
foreach ($path in @($newPage, $oldPage)) { if (Test-Path $path) { Remove-Item -Recurse -Force $path } }
Copy-Item -Recurse (Join-Path $here 'page') $newPage
$index = Join-Path $newPage 'index.html'
$html = [System.IO.File]::ReadAllText($index).Replace('__V__', $stamp)
[System.IO.File]::WriteAllText($index, $html, (New-Object System.Text.UTF8Encoding $false))
$hadPage = Test-Path $livePage
try {
    if ($hadPage) { Rename-Item $livePage 'page.old' }
    Rename-Item $newPage 'page'
} catch {
    if ($hadPage -and -not (Test-Path $livePage) -and (Test-Path $oldPage)) { Rename-Item $oldPage 'page' }
    Stop-Setup "Could not swap in the new lyrics page ($($_.Exception.Message)). Close any window showing $folder and run SETUP.bat again."
}
Remove-Item -Recurse -Force $oldPage -ErrorAction SilentlyContinue
Say 'Lyrics page installed.' 'Green'

# 5. The mod itself. Copy, then rename: a running Apple Music swaps it in by itself.
Copy-Item $built (Join-Path $folder 'amlyrics.dll.tmp') -Force
Move-Item -Force (Join-Path $folder 'amlyrics.dll.tmp') (Join-Path $folder 'amlyrics.dll')
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
Say 'Mod installed.' 'Green'

# 6. The Windhawk part, which Windhawk only lets you add yourself.
if ($Quiet) { Say 'Done.' 'Green'; exit 0 }
$loader = Join-Path $here 'loader\amlyrics-loader.wh.cpp'
Get-Content -Raw $loader | Set-Clipboard
Say ''
Say 'Last step (skip it if you already did it with the same version of the Windhawk part):' 'Cyan'
Say '  1. Windhawk is opening. Click "Create a New Mod".'
Say '     (Updating? Click "Edit" on the existing "Apple Music lyrics swap" mod instead.)'
Say '  2. In the editor, select everything (Ctrl+A) and paste (Ctrl+V).'
Say '     The mod code is already copied for you.'
Say '  3. Click "Compile Mod", then "Exit Editing Mode".'
Say '  4. Open Apple Music, play a song and open its lyrics.'
Say ''
Say "If the clipboard got overwritten, the code is in: $loader"
Start-Process (Join-Path $windhawk 'windhawk.exe')
