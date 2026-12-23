$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $dir 'mihomo.exe'
$sub = Join-Path $dir 'sub.yaml'
$subTmp = Join-Path $dir 'sub.tmp.yaml'
$cfg = Join-Path $dir 'config.yaml'
$cfgTmp = Join-Path $dir 'config.tmp.yaml'
$log = Join-Path $dir 'update.log'
$subUrlFile = Join-Path $dir 'sub-url.txt'

$subUrl = if ($env:MIHOMO_SUB_URL) { $env:MIHOMO_SUB_URL.Trim() } elseif (Test-Path $subUrlFile) { (Get-Content $subUrlFile -Raw -Encoding UTF8).Trim() } else { '' }
if (-not $subUrl) {
    Write-Error "Missing subscription URL: set MIHOMO_SUB_URL env var or create $subUrlFile"
    exit 1
}

function Write-Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
    Add-Content -Path $log -Value $line -Encoding UTF8
    Write-Host $line
}

try {
    & curl.exe -L -f -s -m 30 -A 'clash.meta/v1.19' -o $subTmp $subUrl
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $subTmp) -or (Get-Item $subTmp).Length -lt 1024) {
        Write-Log "FETCH_FAILED exit=$LASTEXITCODE"
        Remove-Item $subTmp -Force -ErrorAction SilentlyContinue
        exit 1
    }

    $raw = [System.IO.File]::ReadAllText($subTmp, [System.Text.Encoding]::UTF8)
    $text = $raw
    $text = [regex]::Replace($text, '(?m)^mixed-port:.*\r?\n', '')
    $text = [regex]::Replace($text, '(?m)^port:.*\r?\n', '')
    $text = [regex]::Replace($text, '(?m)^socks-port:.*\r?\n', '')
    $text = [regex]::Replace($text, '(?m)^allow-lan:.*\r?\n', '')
    $text = [regex]::Replace($text, '(?m)^bind-address:.*\r?\n', '')
    $text = [regex]::Replace($text, '(?m)^external-controller:.*\r?\n', '')
    $text = [regex]::Replace($text, '(?ms)^listeners:.*?(?=^\S|\z)', '')

    $header = @"
mixed-port: 0
allow-lan: false
bind-address: 127.0.0.1
external-controller: '127.0.0.1:19090'
"@

    # Preserve existing listener node bindings across subscription updates if all bound proxies still exist.
    $defaultListeners = @"

listeners:
  - name: jp-1x-1
    type: mixed
    listen: 127.0.0.1
    port: 17891
    proxy: "高速隧道1x-日本-1"
  - name: jp-1x-2
    type: mixed
    listen: 127.0.0.1
    port: 17892
    proxy: "高速隧道1x-日本-2"
  - name: jp-1x-3
    type: mixed
    listen: 127.0.0.1
    port: 17893
    proxy: "高速隧道1x-日本-3"
  - name: jp-1x-4
    type: mixed
    listen: 127.0.0.1
    port: 17894
    proxy: "高速隧道1x-日本-4"
"@

    $listeners = $defaultListeners
    if (Test-Path $cfg) {
        $oldRaw = [System.IO.File]::ReadAllText($cfg, [System.Text.Encoding]::UTF8)
        $oldMatch = [regex]::Match($oldRaw, '(?ms)^listeners:.*?(?=^\S|\z)')
        if ($oldMatch.Success) {
            $boundNames = [regex]::Matches($oldMatch.Value, '(?m)^\s+proxy:\s*["'']?([^"''\r\n]+)["'']?\s*$') | ForEach-Object { $_.Groups[1].Value.Trim() }
            $allPresent = ($boundNames.Count -gt 0)
            foreach ($bn in $boundNames) {
                if ($text -notmatch [regex]::Escape($bn)) {
                    $allPresent = $false
                    break
                }
            }
            if ($allPresent) {
                $listeners = "`r`n" + $oldMatch.Value.TrimEnd()
            }
        }
    }

    $final = $header + "`r`n" + $text.TrimStart() + "`r`n" + $listeners.TrimStart() + "`r`n"
    [System.IO.File]::WriteAllText($cfgTmp, $final, (New-Object System.Text.UTF8Encoding($false)))

    & $exe -t -d $dir -f $cfgTmp | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Log "VALIDATE_FAILED exit=$LASTEXITCODE"
        Remove-Item $subTmp, $cfgTmp -Force -ErrorAction SilentlyContinue
        exit 1
    }

    $changed = $true
    if (Test-Path $cfg) {
        $oldCfg = [System.IO.File]::ReadAllText($cfg, [System.Text.Encoding]::UTF8)
        if ($oldCfg -eq $final) { $changed = $false }
    }

    Move-Item -Path $subTmp -Destination $sub -Force
    Move-Item -Path $cfgTmp -Destination $cfg -Force

    $running = Get-Process -Name 'mihomo' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
    if (-not $running) {
        Start-ScheduledTask -TaskName 'Mihomo-JP-Pool' -ErrorAction SilentlyContinue
        Write-Log "UPDATED changed=$changed action=started_via_task"
    } elseif ($changed) {
        $body = (@{ path = $cfg } | ConvertTo-Json -Compress)
        Invoke-RestMethod -Method Put -Uri 'http://127.0.0.1:19090/configs?force=true' -ContentType 'application/json' -Body $body -TimeoutSec 10 | Out-Null
        Write-Log "UPDATED changed=true action=hot_reloaded"
    } else {
        Write-Log "NO_CHANGE"
    }
} catch {
    Write-Log "ERROR: $($_.Exception.Message)"
    Remove-Item $subTmp, $cfgTmp -Force -ErrorAction SilentlyContinue
    exit 1
}
