$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $dir 'mihomo.exe'
$cfg = Join-Path $dir 'config.yaml'

if (-not (Test-Path $exe)) {
    Write-Error "mihomo.exe not found in $dir"
    exit 1
}
if (-not (Test-Path $cfg)) {
    Write-Error "config.yaml not found in $dir (run update-sub.ps1 first)"
    exit 1
}

$existing = Get-Process -Name 'mihomo' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
if ($existing) {
    Write-Host "mihomo is already running (PID: $($existing.Id -join ', '))"
    exit 0
}

Start-Process -FilePath $exe -ArgumentList "-d `"$dir`" -f `"$cfg`"" -WindowStyle Hidden
Write-Host 'mihomo started (ports 17891-17894)'
