# Downloads RIFE ncnn-Vulkan (MIT licence, by nihui) into tools\rife: AI frame interpolation for
# "2x smooth motion". Vulkan means it runs on AMD, NVIDIA and Intel GPUs - no CUDA required.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root 'tools\rife'
$url = 'https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-windows.zip'
$zip = Join-Path $env:TEMP 'rife-ncnn-vulkan.zip'

Write-Host "Downloading RIFE ncnn-vulkan..."
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
New-Item -ItemType Directory -Force $dest | Out-Null
Expand-Archive -Path $zip -DestinationPath $dest -Force
Remove-Item $zip

# The archive nests everything in a sub-folder; flatten it.
$exe = Get-ChildItem -Path $dest -Recurse -Filter 'rife-ncnn-vulkan.exe' | Select-Object -First 1
if (-not $exe) { throw 'rife-ncnn-vulkan.exe not found in the archive' }
if ($exe.DirectoryName -ne $dest) {
  Get-ChildItem $exe.DirectoryName | Move-Item -Destination $dest -Force
  Get-ChildItem $dest -Directory | Where-Object { $_.Name -like 'rife-ncnn-vulkan-*' } | Remove-Item -Recurse -Force
}
Write-Host "Installed to $dest"
Write-Host "Models:" ((Get-ChildItem $dest -Directory -Filter 'rife*').Name -join ', ')
Write-Host "Restart the Revive server to enable AI smooth motion."
