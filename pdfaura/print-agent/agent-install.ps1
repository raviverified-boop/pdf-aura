# PDFAura Print Agent installer for Windows 11
# Run from an elevated PowerShell window.
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $MyInvocation.MyCommand.Path
$installRoot = Join-Path $env:ProgramFiles 'PDFAura'
$agentDir = Join-Path $installRoot 'PrintAgent'
New-Item -ItemType Directory -Force -Path $agentDir | Out-Null
Copy-Item (Join-Path $source 'agent.ps1') $agentDir -Force
Copy-Item (Join-Path $source 'agent-launcher.vbs') $agentDir -Force
Copy-Item (Join-Path $source 'agent-config.example.json') (Join-Path $agentDir 'agent-config.json') -Force

Write-Host ''
Write-Host 'PDFAura Print Agent setup' -ForegroundColor Cyan
$serverUrl = Read-Host 'PDFAura server URL [https://pdfaura.in]'
if ([string]::IsNullOrWhiteSpace($serverUrl)) { $serverUrl = 'https://pdfaura.in' }
$secureKey = Read-Host 'PRINT_AGENT_KEY from Render (secret)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try { $agentKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ([string]::IsNullOrWhiteSpace($agentKey)) { throw 'Agent key cannot be empty.' }

$config = [ordered]@{
  serverUrl = $serverUrl.TrimEnd('/')
  agentKey = $agentKey
  pollSeconds = 3
  printerName = ''
  sumatraPath = (Join-Path $installRoot 'components\\SumatraPDF.exe')
  libreOfficePath = (Join-Path $installRoot 'components\\LibreOffice\\program\\soffice.exe')
}
$config | ConvertTo-Json | Set-Content (Join-Path $agentDir 'agent-config.json') -Encoding UTF8

# Create a logon task that starts silently for the current Windows user.
$taskName = 'PDFAura Print Agent'
$launcher = Join-Path $agentDir 'agent-launcher.vbs'
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $launcher + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Starts the PDFAura background print agent at Windows sign-in.' -Force | Out-Null
Write-Host ''
Write-Host 'Agent installed and configured to start at sign-in.' -ForegroundColor Green
Write-Host 'NOTE: Printing engines must be placed in C:\Program Files\PDFAura\components before printing can work.' -ForegroundColor Yellow
$runNow = Read-Host 'Start the agent now? (Y/N)'
if ($runNow -match '^(Y|y)$') { Start-ScheduledTask -TaskName $taskName }
Write-Host 'Setup complete.'
