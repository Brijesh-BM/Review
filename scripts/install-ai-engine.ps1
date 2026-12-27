# Downloads the Real-ESRGAN ncnn-Vulkan upscaler (BSD-3-Clause, by xinntao) into tools\realesrgan.
# Vulkan means it runs on AMD, NVIDIA and Intel GPUs - no CUDA required.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root 'tools\realesrgan'
$url = 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip'
$sha256 = 'abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d'
$zip = Join-Path $env:TEMP 'realesrgan-ncnn-vulkan.zip'

Write-Host "Downloading Real-ESRGAN ncnn-vulkan..."
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
$got = (Get-FileHash -Algorithm SHA256 $zip).Hash
if ($got -ne $sha256) { Remove-Item $zip; throw "Download refused: SHA-256 is $got, expected $sha256" }
if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
New-Item -ItemType Directory -Force $dest | Out-Null
Expand-Archive -Path $zip -DestinationPath $dest -Force
Remove-Item $zip

# Some archives nest everything in a sub-folder; flatten it.
$exe = Get-ChildItem -Path $dest -Recurse -Filter 'realesrgan-ncnn-vulkan.exe' | Select-Object -First 1
if (-not $exe) { throw 'realesrgan-ncnn-vulkan.exe not found in the archive' }
if ($exe.DirectoryName -ne $dest) {
  Get-ChildItem $exe.DirectoryName | Move-Item -Destination $dest -Force
}
# Extra models kept in the project (Real-ESRGAN "general v3", BSD-3-Clause, converted to ncnn by scripts\convert-general-x4v3.py).
$extra = Join-Path $root 'assets\ai-models'
if (Test-Path $extra) { Copy-Item (Join-Path $extra '*') (Join-Path $dest 'models') -Force }
# The sample images in the archive are not needed.
Get-ChildItem $dest -File | Where-Object { $_.Extension -in '.jpg', '.png', '.mp4', '.gif' } | Remove-Item -Force

Write-Host "Installed to $dest"
Write-Host "Models:" (Get-ChildItem (Join-Path $dest 'models') -Filter *.param | ForEach-Object { $_.BaseName }) -Separator ' '
Write-Host "Restart the Revive server to enable the AI engine."
