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
    $text = [regex]::Replace($text, '(?ms)^sub-rules:.*?(?=^\S|\z)', '')
    $text = [regex]::Replace($text, '(?ms)^listeners:.*?(?=^\S|\z)', '')

    $header = @"
mixed-port: 0
allow-lan: false
bind-address: 127.0.0.1
external-controller: '127.0.0.1:19090'
"@

    function Unquote-YamlValue([string]$raw) {
        $s = [string]$raw
        $s = $s.Trim()
        if ($s.Length -ge 2 -and $s.StartsWith('"') -and $s.EndsWith('"')) {
            return ($s.Substring(1, $s.Length - 2) -replace '\\(["\\])', '$1')
        }
        if ($s.Length -ge 2 -and $s.StartsWith("'") -and $s.EndsWith("'")) {
            return ($s.Substring(1, $s.Length - 2) -replace "''", "'")
        }
        return $s
    }

    function Quote-YamlDouble([string]$value) {
        $escaped = ([string]$value).Replace('\', '\\').Replace('"', '\"')
        return '"' + $escaped + '"'
    }

    # Preserve existing listener node bindings across subscription updates (supports both legacy proxy: and sub-rules rule:).
    $targetPorts = @(17891, 17892, 17893, 17894)
    $bindings = @{
        '17891' = '高速隧道1x-日本-1'
        '17892' = '高速隧道1x-日本-2'
        '17893' = '高速隧道1x-日本-3'
        '17894' = '高速隧道1x-日本-4'
    }

    if (Test-Path $cfg) {
        $oldRaw = [System.IO.File]::ReadAllText($cfg, [System.Text.Encoding]::UTF8)
        $oldSubRules = @{}
        $oldSubMatch = [regex]::Match($oldRaw, '(?ms)^sub-rules:.*?(?=^\S|\z)')
        if ($oldSubMatch.Success) {
            $curRule = ''
            foreach ($line in ($oldSubMatch.Value -split '\r?\n')) {
                if ($line -match '^sub-rules:\s*$') { continue }
                if ($line -match '^\s*(?:#.*)?$') { continue }
                if ($line -notmatch '^\s*-\s') {
                    $keyM = [regex]::Match($line, '^\s+(''(?:[^'']|'''')*''|"(?:[^"\\]|\\.)*"|[a-zA-Z0-9_.:-]+):\s*$')
                    if ($keyM.Success) {
                        $curRule = (Unquote-YamlValue $keyM.Groups[1].Value).Trim()
                    }
                    continue
                }
                if (-not $curRule) { continue }
                $itemM = [regex]::Match($line, '^\s*-\s+(.+)$')
                if (-not $itemM.Success) { continue }
                $ruleText = (Unquote-YamlValue $itemM.Groups[1].Value).Trim()
                $mm = [regex]::Match($ruleText, '(?i)^MATCH\s*,\s*(.+)$')
                if ($mm.Success -and -not $oldSubRules.ContainsKey($curRule)) {
                    $oldSubRules[$curRule] = (Unquote-YamlValue $mm.Groups[1].Value).Trim()
                }
            }
        }

        $oldMatch = [regex]::Match($oldRaw, '(?ms)^listeners:.*?(?=^\S|\z)')
        if ($oldMatch.Success) {
            $oldListeners = @()
            $curListener = $null
            foreach ($line in ($oldMatch.Value -split '\r?\n')) {
                if ($line -match '^listeners:\s*$') { continue }
                $sm = [regex]::Match($line, '^\s*-\s*name:\s*(.+)$')
                if ($sm.Success) {
                    if ($curListener) { $oldListeners += $curListener }
                    $curListener = @{ port = 0; proxy = ''; rule = '' }
                    continue
                }
                if (-not $curListener) { continue }
                $kv = [regex]::Match($line, '^\s+([a-zA-Z0-9_-]+):\s*(.+)$')
                if (-not $kv.Success) { continue }
                $k = $kv.Groups[1].Value
                $v = (Unquote-YamlValue $kv.Groups[2].Value).Trim()
                if ($k -eq 'port') { $curListener.port = [int]$v }
                elseif ($k -eq 'proxy') { $curListener.proxy = $v }
                elseif ($k -eq 'rule') { $curListener.rule = $v }
            }
            if ($curListener) { $oldListeners += $curListener }

            $oldBindings = @{}
            $resolvedCount = 0
            foreach ($l in $oldListeners) {
                $bound = if ($l.proxy) { $l.proxy } elseif ($l.rule -and $oldSubRules.ContainsKey($l.rule)) { $oldSubRules[$l.rule] } else { '' }
                if ($l.port -gt 0 -and $bound) {
                    $oldBindings[[string]$l.port] = $bound
                    $resolvedCount += 1
                }
            }

            $allPresent = ($oldListeners.Count -gt 0 -and $resolvedCount -eq $oldListeners.Count -and $oldBindings.Count -gt 0)
            if ($allPresent) {
                foreach ($bn in $oldBindings.Values) {
                    if ($text -notmatch [regex]::Escape($bn)) {
                        $allPresent = $false
                        break
                    }
                }
            }
            if ($allPresent) {
                foreach ($p in $targetPorts) {
                    $pk = [string]$p
                    if ($oldBindings.ContainsKey($pk)) {
                        $bindings[$pk] = $oldBindings[$pk]
                    }
                }
            }
        }
    }

    $subRuleLines = @('sub-rules:')
    $listenerLines = @('listeners:')
    for ($i = 0; $i -lt $targetPorts.Count; $i++) {
        $idx = $i + 1
        $port = $targetPorts[$i]
        $ruleName = "agy-jp-$idx"
        $proxySingleEscaped = ([string]$bindings[[string]$port]) -replace "'", "''"
        $subRuleLines += "  ${ruleName}:"
        $subRuleLines += '    - DOMAIN,play.googleapis.com,REJECT'
        $subRuleLines += '    - DOMAIN,firebaselogging-pa.googleapis.com,REJECT'
        $subRuleLines += "    - 'MATCH,$proxySingleEscaped'"
        $listenerLines += "  - name: jp-1x-$idx"
        $listenerLines += '    type: mixed'
        $listenerLines += '    listen: 127.0.0.1'
        $listenerLines += "    port: $port"
        $listenerLines += "    rule: $ruleName"
    }
    $routingBlock = ($subRuleLines + $listenerLines) -join "`r`n"

    $final = $header + "`r`n" + $text.TrimStart() + "`r`n" + $routingBlock + "`r`n"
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
