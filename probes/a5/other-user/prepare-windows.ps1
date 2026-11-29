# Makes a second local user of this machine, probeother, who is not an administrator and owns nothing of the run,
# and a folder that user can read holding node, the attempt and playwright-core. A failure here leaves the probes
# running without the other user; each cell then says so.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $PSScriptRoot
$target = 'C:\a5-other'

function Fail([string] $reason) {
  Write-Output "other user not prepared: $reason"
  "PROBE_OTHER_USER=0" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
  "PROBE_OTHER_ERROR=$reason" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
  exit 0
}

try {
  net user probeother "$env:PROBE_OTHER_PASSWORD" /add | Out-Null
  New-Item -ItemType Directory -Force "$target\node_modules" | Out-Null
  Copy-Item (Get-Command node).Source "$target\node.exe"
  Copy-Item "$here\other-user\attempt.ts" "$target\attempt.ts"
  Copy-Item -Recurse "$here\node_modules\playwright-core" "$target\node_modules\playwright-core"
  Set-Content -Path "$target\package.json" -Value '{ "type": "module" }' -Encoding ascii
  icacls $target /grant 'probeother:(OI)(CI)M' /T | Out-Null
} catch {
  Fail "setup: $($_.Exception.Message)"
}

try {
  $secret = ConvertTo-SecureString $env:PROBE_OTHER_PASSWORD -AsPlainText -Force
  $credential = New-Object System.Management.Automation.PSCredential('probeother', $secret)
  $payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"kind":"whoami"}'))
  $process = Start-Process -FilePath "$target\node.exe" -ArgumentList "$target\attempt.ts", $payload -Credential $credential -WorkingDirectory $target -RedirectStandardOutput "$target\check-out.txt" -RedirectStandardError "$target\check-err.txt" -Wait -PassThru
  $out = Get-Content -Raw "$target\check-out.txt"
  $err = Get-Content -Raw "$target\check-err.txt"
  Write-Output "check: exit $($process.ExitCode) $out $err"
  if ($out -notmatch '"user":"probeother"') { Fail "the other user could not run node: $out $err" }
} catch {
  Fail "start as the other user: $($_.Exception.Message)"
}

"PROBE_OTHER_USER=1" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
"PROBE_OTHER_DIR=$target" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
