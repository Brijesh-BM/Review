# One-time setup of the Revive GPU worker on a Windows PC with an NVIDIA GPU.
#   powershell -ExecutionPolicy Bypass -File setup-windows.ps1            (CUDA PyTorch, normal)
#   powershell -ExecutionPolicy Bypass -File setup-windows.ps1 -Cpu       (no NVIDIA GPU: testing only)
#   powershell -ExecutionPolicy Bypass -File setup-windows.ps1 -SeedVR2   (also install SeedVR2)
param([switch]$Cpu, [switch]$SeedVR2)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  Write-Host 'Installing uv (Python manager)...'
  powershell -ExecutionPolicy Bypass -c "irm https://astral.sh/uv/install.ps1 | iex"
  $env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
}
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Warning 'FFmpeg not found on PATH: winget install Gyan.FFmpeg' }

uv venv .venv --python 3.12
$index = if ($Cpu) { 'https://download.pytorch.org/whl/cpu' } else { 'https://download.pytorch.org/whl/cu124' }
uv pip install --python .venv torch torchvision --index-url $index
uv pip install --python .venv -r requirements.txt

if ($SeedVR2) {
  git clone --depth 1 https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler seedvr2
  uv pip install --python .venv -r seedvr2\requirements.txt
  Write-Host "SeedVR2 installed. Start the worker with:  `$env:SEEDVR2_DIR='$PSScriptRoot\seedvr2'"
}

if (-not $env:WORKER_TOKEN) {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $t = ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLower()
} else { $t = $env:WORKER_TOKEN }
Set-Content -Path start-worker.bat -Encoding ascii -Value @"
@echo off
cd /d "%~dp0"
set WORKER_TOKEN=$t
$(if ($SeedVR2) { "set SEEDVR2_DIR=%~dp0seedvr2" })
.venv\Scripts\python.exe worker.py --port 7860
pause
"@
Write-Host "`nDone. Start the worker with start-worker.bat"
Write-Host "In Revive > GPU workers, add:  https://<this-pc-ip>:7860   token: $t"
Write-Host "The worker prints its certificate fingerprint when it starts: paste that too."
