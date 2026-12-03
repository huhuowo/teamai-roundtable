[CmdletBinding()]
param([ValidateSet('status','start','restart','upgrade','doctor')][string]$Action='status')
$ErrorActionPreference='Stop'
$base=$PSScriptRoot
$lobbyPort=if ($env:ROUNDTABLE_LOBBY_PORT) { [int]$env:ROUNDTABLE_LOBBY_PORT } else {3846}
$mainPort=if ($env:ROUNDTABLE_MAIN_PORT) { [int]$env:ROUNDTABLE_MAIN_PORT } else {3847}
if ($mainPort -eq $lobbyPort -or [Math]::Min($mainPort,$lobbyPort) -lt 1 -or [Math]::Max($mainPort,$lobbyPort) -gt 65535) { throw 'Invalid port pair' }
$lobby="http://127.0.0.1:$lobbyPort"
$main="http://127.0.0.1:$mainPort"
function Listener([int]$port) {
  Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess
}
function Room {
  $s=Invoke-RestMethod "$main/api/state" -TimeoutSec 5
  if (!$s.meeting.id -or $s.paths.codeDir -ne $base) { throw "Unexpected room at $main" }
  if ($env:ROUNDTABLE_LOBBY_ROOT -and $s.paths.minutesDir -ne (Join-Path $env:ROUNDTABLE_LOBBY_ROOT 'minutes')) { throw 'Unexpected room data directory' }
  $s
}
function LobbyProcess([int]$owner) {
  $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
  $entry=[regex]::Escape((Join-Path $base 'lobby.mjs'))
  if ($proc.Name -ne 'node.exe' -or $proc.CommandLine -notmatch ('(?i)^(?:"[^"]+"|\S+)\s+(?:"?'+$entry+'"?|lobby\.mjs)(?:\s|$)')) {throw "Unexpected lobby process on $lobbyPort"}
  $rows=Invoke-RestMethod "$lobby/rooms" -TimeoutSec 15
  if ('main' -notin @($rows.id)) {throw 'Lobby identity check failed'}
  Get-Process -Id $owner
}
function Wait-Free([int]$port) {
  foreach ($i in 1..20) { if (!(Listener $port)) {return}; Start-Sleep -Milliseconds 250 }
  throw "Port $port is still in use"
}
if ($Action -eq 'doctor') { & (Join-Path $base 'roundtable-doctor.ps1'); exit $LASTEXITCODE }
$lobbyOwner=Listener $lobbyPort
$roomOwner=Listener $mainPort
if ($lobbyOwner) {$lp=LobbyProcess $lobbyOwner}
if ($roomOwner) {$s=Room}
if ($Action -eq 'status') {
  $version='offline'
  if ($roomOwner) {
    $info=Invoke-RestMethod "$main/api/room-info" -TimeoutSec 5
    $version=if (!$info.entryHash) {'unknown'} elseif ($info.entryHash -eq (Get-FileHash (Join-Path $base 'server.mjs')).Hash) {'matches-disk'} else {'restart-needed'}
  }
  [pscustomobject]@{serverEntry=$version;lobby=$lobby;lobbyPid=$lobbyOwner;room=$main;roomPid=$roomOwner;meeting=$s.meeting.id;busy=$s.busy;codeDir=$s.paths.codeDir} | ConvertTo-Json
  exit 0
}
if ($Action -in 'restart','upgrade') {
  if ($roomOwner) {
    $ack=Invoke-RestMethod "$main/api/shutdown?keepRecoverable=1" -Method Post -TimeoutSec 8
    if (!$ack.ok -or !$ack.keepRecoverable) {throw 'Room did not confirm recoverable shutdown'}
    Wait-Free $mainPort
  }
  if ($lobbyOwner) {
    if ((Listener $lobbyPort) -ne $lp.Id -or $lp.HasExited) {throw 'Lobby process changed'}
    $lp.Kill()
    Wait-Free $lobbyPort
  }
}
if (!(Listener $lobbyPort)) {
  $node=(Get-Command node.exe).Source
  $entry=Join-Path $base 'lobby.mjs'
  $child=Start-Process $node -ArgumentList ('"'+$entry+'" --no-open') -WorkingDirectory $base -WindowStyle Hidden -PassThru
  foreach ($i in 1..30) { if (Listener $lobbyPort) {break}; if ($child.HasExited) {throw 'Lobby exited during startup'}; Start-Sleep -Milliseconds 200 }
}
$null=LobbyProcess (Listener $lobbyPort)
# Enter through the same route used by the lobby page.
$client=New-Object System.Net.WebClient
try {
  $client.Headers['Origin']=$lobby
  $null=$client.UploadString("$lobby/enter/main",'POST','')
} finally {$client.Dispose()}
$s=Room
Write-Output "Ready: $lobby (room $main). Select Restore in the room to resume a saved meeting."