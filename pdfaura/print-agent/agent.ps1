
# PDFAura Print Agent (Windows 10/11)
# Requires SumatraPDF (PDF/image printing) and LibreOffice (DOC/DOCX conversion).

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$configPath = Join-Path $root 'agent-config.json'

if (!(Test-Path $configPath)) {
  Copy-Item (Join-Path $root 'agent-config.example.json') $configPath
  Write-Host 'Edit agent-config.json, then run again.'
  Read-Host 'Press Enter'
  exit
}

$config = Get-Content $configPath -Raw | ConvertFrom-Json

if (!$config.agentKey -or $config.agentKey.StartsWith('SET_')) {
  throw 'Set agentKey in agent-config.json and Render environment first.'
}

$tmp = Join-Path $env:TEMP 'PDFAuraPrint'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$headers = @{ 'X-Print-Agent-Key' = $config.agentKey }

function Get-AvailablePrinter {
  # Use Windows' installed printer list.
  $printers = @()

  try {
    $printers = @(Get-CimInstance -ClassName Win32_Printer -ErrorAction Stop | Where-Object {
      $_.Name -and -not $_.WorkOffline -and $_.PrinterStatus -ne 7
    })
  } catch {
    try {
      $printers = @(Get-Printer -ErrorAction Stop | Where-Object {
        $_.Name -and $_.PrinterStatus -notin @('Offline','Error','NotAvailable')
      })
    } catch {
      $printers = @()
    }
  }

  if ($printers.Count -eq 0) { return $null }

  if ($config.printerName) {
    $preferred = $printers | Where-Object {
      $_.Name -eq $config.printerName
    } | Select-Object -First 1

    if ($preferred) { return [string]$preferred.Name }
  }

  $default = $printers | Where-Object {
    $_.Default -eq $true
  } | Select-Object -First 1

  if ($default) { return [string]$default.Name }

  return [string]$printers[0].Name
}

function Invoke-Print([string]$path,[string]$mode,[string]$printerName) {
  $ext = [IO.Path]::GetExtension($path).ToLowerInvariant()

  if ($ext -in @('.doc','.docx')) {
    if (!(Test-Path $config.libreOfficePath)) {
      throw 'DOC/DOCX conversion component is not available in the Print Agent.'
    }

    $out = Join-Path $tmp 'converted'
    New-Item -ItemType Directory -Force $out | Out-Null

    & $config.libreOfficePath --headless --convert-to pdf --outdir $out $path | Out-Null

    $pdf = Join-Path $out ([IO.Path]::GetFileNameWithoutExtension($path)+'.pdf')

    if (!(Test-Path $pdf)) {
      throw 'DOC/DOCX to PDF conversion failed.'
    }

    $path = $pdf
  }

  if (!(Test-Path $config.sumatraPath)) {
    throw 'PDF/image print component is not available in the Print Agent.'
  }

  $settings = 'paper=A4'

  if ($mode -eq 'bw') {
    $settings = 'paper=A4,monochrome'
  }

  & $config.sumatraPath '-print-to' $printerName '-silent' '-print-settings' $settings $path

  if ($LASTEXITCODE -ne 0) {
    throw "Print engine returned exit code $LASTEXITCODE"
  }
}

Write-Host 'PDFAura Print Agent running in background mode.'
Write-Host 'Heartbeat enabled. Printer availability is checked separately.'

while ($true) {
  try {

    # HEARTBEAT: Tell the server this Windows agent is online.
    Invoke-RestMethod `
      -Method Post `
      -Uri ($config.serverUrl.TrimEnd('/')+'/api/print/heartbeat') `
      -Headers $headers `
      -TimeoutSec 10 | Out-Null

    # Check for an available printer only after sending heartbeat.
    $printerName = Get-AvailablePrinter

    if (!$printerName) {
      Write-Host 'Agent online. No Windows printer is currently available. Print jobs will remain queued.'
      Start-Sleep -Seconds 5
      continue
    }

    $job = Invoke-RestMethod `
      -Uri ($config.serverUrl.TrimEnd('/')+'/api/print/next') `
      -Headers $headers `
      -TimeoutSec 20

    if ($job.job) {
      $j = $job.job
      $file = Join-Path $tmp ([Guid]::NewGuid().ToString()+$j.extension)

      try {
        Invoke-WebRequest `
          -Uri ($config.serverUrl.TrimEnd('/')+'/api/print/download?id='+[uri]::EscapeDataString($j.id)) `
          -Headers $headers `
          -OutFile $file `
          -TimeoutSec 60

        Invoke-Print $file $j.mode $printerName

        Invoke-RestMethod `
          -Method Post `
          -Uri ($config.serverUrl.TrimEnd('/')+'/api/print/complete') `
          -Headers $headers `
          -ContentType 'application/json' `
          -Body (@{id=$j.id;ok=$true}|ConvertTo-Json) | Out-Null

      } catch {
        $msg = $_.Exception.Message

        Invoke-RestMethod `
          -Method Post `
          -Uri ($config.serverUrl.TrimEnd('/')+'/api/print/complete') `
          -Headers $headers `
          -ContentType 'application/json' `
          -Body (@{id=$j.id;ok=$false;message=$msg}|ConvertTo-Json) | Out-Null

        Write-Warning $msg

      } finally {
        Remove-Item $file -Force -ErrorAction SilentlyContinue
      }
    }

  } catch {
    Write-Warning $_.Exception.Message
    Start-Sleep -Seconds 4
  }

  Start-Sleep -Seconds ([Math]::Max(1,[int]$config.pollSeconds))
}
