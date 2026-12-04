# Builds the ready-to-run app: dist\iTunes Black Edition\iTunes Black Edition.exe (a folder, no
# installer) and a zip of that folder for a GitHub release. Python is bundled, so users need nothing
# else. Builds in its own environment (.venv-build) so only the app's dependencies get packed.
#   powershell -ExecutionPolicy Bypass -File build.ps1 [-Version 1.0]
param([string]$Version = "1.0")
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$name = "iTunes Black Edition"

if (-not (Test-Path .venv-build)) { python -m venv .venv-build }
$py = Join-Path $PSScriptRoot ".venv-build\Scripts\python.exe"
& $py -m pip install --quiet --upgrade pip
& $py -m pip install --quiet -r requirements.txt pyinstaller
if ($LASTEXITCODE) { throw "pip install failed" }

# --onedir (the default), not --onefile: starts faster and antivirus flags it far less often
& $py -m PyInstaller --noconfirm --clean --windowed --name $name `
    --icon assets\app.ico `
    --add-data "ui;ui" --add-data "assets\app.ico;assets" `
    main.py
if ($LASTEXITCODE) { throw "PyInstaller failed" }

Copy-Item README.md, LICENSE, config.example.json "dist\$name\"
$zip = "dist\iTunes-Black-Edition-$Version-windows.zip"
if (Test-Path $zip) { Remove-Item $zip }
Compress-Archive -Path "dist\$name" -DestinationPath $zip
Write-Host "Built dist\$name\$name.exe and $zip"
