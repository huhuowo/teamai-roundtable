[CmdletBinding()]
param()
$ErrorActionPreference = 'Continue'
$base = $PSScriptRoot
$lobbyPort = if ($env:ROUNDTABLE_LOBBY_PORT) { [int]$env:ROUNDTABLE_LOBBY_PORT } else { 3846 }
$mainPort = if ($env:ROUNDTABLE_MAIN_PORT) { [int]$env:ROUNDTABLE_MAIN_PORT } else { 3847 }
$script:fail = 0
function Report([string]$level, [string]$name, [string]$detail) {
  if ($level -eq 'FAIL') { $script:fail += 1 }
  Write-Output ("[{0}] {1}: {2}" -f $level, $name, $detail)
}
function Listener([int]$port) {
  (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
}

Write-Output '圆桌 doctor（只读自检：不改文件、不重启、不读取凭据内容）'
Write-Output ('=' * 56)

# 1) 配置：用真正的 config.mjs 加载器验 schema，避免 doctor 和运行时两套规则
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Report 'FAIL' 'Node' 'PATH 中找不到 node.exe'
} else {
  Report 'PASS' 'Node' $node
  Push-Location $base
  try {
    $probe = @'
import { CONFIG } from './config.mjs';
console.log(JSON.stringify({
  source: CONFIG.source,
  sharedDir: CONFIG.sharedDir,
  minutesDir: CONFIG.minutesDir,
  members: CONFIG.members.map(m => ({ id: m.id, runner: m.runner, workspace: m.workspace, bin: m.bin, nodeBin: m.nodeBin, hasCredentials: Boolean(m.credentialsFile) }))
}));
'@
    $raw = & $node --input-type=module -e $probe 2>&1
    if ($LASTEXITCODE -ne 0) {
      Report 'FAIL' '配置' '无法加载配置，请检查 JSON 语法、成员 id 是否唯一以及 runner 类型。'
    } else {
      $cfg = ($raw | Out-String) | ConvertFrom-Json
      if (-not $cfg.source) { Report 'FAIL' '配置' '未找到 roundtable.config.json，当前是空配置' }
      else { Report 'PASS' '配置' $cfg.source }
      if ($cfg.members.Count -eq 0) { Report 'FAIL' '成员' '没有任何成员' }
      foreach ($m in $cfg.members) {
        if (-not $m.workspace -or -not (Test-Path -LiteralPath $m.workspace)) { Report 'FAIL' ("成员/{0}" -f $m.id) "workspace 不存在: $($m.workspace)" }
        else { Report 'PASS' ("成员/{0}" -f $m.id) ("{0} · {1}" -f $m.runner, $m.workspace) }
        foreach ($key in @('bin', 'nodeBin')) {
          if ($m.$key) {
            if (Test-Path -LiteralPath $m.$key) { Report 'PASS' ("成员/{0}/{1}" -f $m.id, $key) $m.$key }
            else { Report 'FAIL' ("成员/{0}/{1}" -f $m.id, $key) "路径不存在: $($m.$key)" }
          }
        }
        if ($m.hasCredentials -eq $false -and $m.runner -eq 'dsh') { Report 'WARN' ("成员/{0}/凭据" -f $m.id) '未配置 credentialsFile' }
      }
      foreach ($dir in @(@('sharedDir', $cfg.sharedDir), @('minutesDir', $cfg.minutesDir))) {
        if ($dir[1] -and (Test-Path -LiteralPath $dir[1])) { Report 'PASS' $dir[0] $dir[1] }
        elseif ($dir[1]) { Report 'WARN' $dir[0] "目录不存在（首次写入时会创建）: $($dir[1])" }
      }
    }
  } finally { Pop-Location }
}

# 2) 端口与进程归属
foreach ($item in @(@('厅堂', $lobbyPort, 'lobby.mjs'), @('主桌', $mainPort, 'server.mjs'))) {
  $name = $item[0]; $port = [int]$item[1]; $entry = $item[2]
  $owner = Listener $port
  if (-not $owner) { Report 'WARN' ("端口/{0}" -f $name) "$port 未监听"; continue }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$owner" -ErrorAction SilentlyContinue
  if (-not $proc) { Report 'WARN' ("端口/{0}" -f $name) "$port 被 PID $owner 占用，读不到命令行"; continue }
  if ($proc.Name -eq 'node.exe' -and $proc.CommandLine -match [regex]::Escape($entry)) {
    Report 'PASS' ("端口/{0}" -f $name) "$port · PID $owner · $entry"
  } else {
    Report 'FAIL' ("端口/{0}" -f $name) "$port 被非预期进程占用：PID $owner $($proc.Name)"
  }
}

# 3) 主桌版本与会议状态（只读 GET）
$mainOwner = Listener $mainPort
if ($mainOwner) {
  try {
    $info = Invoke-RestMethod "http://127.0.0.1:$mainPort/api/room-info" -TimeoutSec 5
    $diskHash = (Get-FileHash (Join-Path $base 'server.mjs')).Hash
    if (-not $info.entryHash) { Report 'WARN' '版本' '运行进程未上报入口哈希（旧版），需重启后才能比对' }
    elseif ($info.entryHash -eq $diskHash) { Report 'PASS' '版本' '磁盘代码与运行进程一致' }
    else { Report 'WARN' '版本' '磁盘已更新，当前进程仍是旧版；重启后生效' }
    $state = Invoke-RestMethod "http://127.0.0.1:$mainPort/api/state" -TimeoutSec 5
    Report 'PASS' '会议' ("{0} · {1}" -f $state.meeting.topic, $state.meeting.id)
    Report 'PASS' '忙闲' ("busy={0} · chatBusy={1}" -f $state.busy, $state.chatBusy)
  } catch {
    Report 'FAIL' '主桌接口' $_.Exception.Message
  }
}

# 4) 厅堂是否能列出主桌
if (Listener $lobbyPort) {
  try {
    $rooms = Invoke-RestMethod "http://127.0.0.1:$lobbyPort/rooms" -TimeoutSec 10
    if ('main' -in @($rooms.id)) { Report 'PASS' '厅堂' 'rooms 列表含 main' }
    else { Report 'FAIL' '厅堂' 'rooms 列表里没有 main' }
  } catch {
    Report 'FAIL' '厅堂接口' $_.Exception.Message
  }
}

Write-Output ('=' * 56)
Write-Output ("结果：{0}" -f $(if ($script:fail) { "$script:fail 项失败" } else { '无失败项（WARN 不影响继续使用）' }))
exit $(if ($script:fail) { 1 } else { 0 })
