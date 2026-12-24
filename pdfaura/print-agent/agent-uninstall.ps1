$ErrorActionPreference = 'SilentlyContinue'
Stop-ScheduledTask -TaskName 'PDFAura Print Agent'
Unregister-ScheduledTask -TaskName 'PDFAura Print Agent' -Confirm:$false
Remove-Item (Join-Path $env:ProgramFiles 'PDFAura') -Recurse -Force
Write-Host 'PDFAura Print Agent removed.' -ForegroundColor Green
