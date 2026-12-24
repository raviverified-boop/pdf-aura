; Inno Setup 6 installer source. Build on Windows with Inno Setup 6.
#define MyAppName "PDFAura Print Agent"
#define MyAppVersion "1.0.0"
[Setup]
AppId={{D1B8D47A-8A7C-49AF-9E30-7C0A4E61A11B}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
DefaultDirName={autopf}\PDFAura
DefaultGroupName=PDFAura
OutputDir=Output
OutputBaseFilename=PDFAura-Print-Agent-Setup
PrivilegesRequired=admin
ArchitecturesInstallIn64BitMode=x64
UninstallDisplayIcon={app}\PrintAgent\agent.ps1
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
[Files]
Source: "agent.ps1"; DestDir: "{app}\PrintAgent"; Flags: ignoreversion
Source: "agent-launcher.vbs"; DestDir: "{app}\PrintAgent"; Flags: ignoreversion
Source: "install.ps1"; DestDir: "{app}\PrintAgent"; Flags: ignoreversion
Source: "uninstall.ps1"; DestDir: "{app}\PrintAgent"; Flags: ignoreversion
Source: "agent-config.example.json"; DestDir: "{app}\PrintAgent"; DestName: "agent-config.json"; Flags: onlyifdoesntexist
; Put licensed portable engine files in these folders before compiling the full installer:
Source: "components\*"; DestDir: "{app}\components"; Flags: recursesubdirs ignoreversion skipifsourcedoesntexist
[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File \"{app}\PrintAgent\install.ps1\""; Flags: postinstall runascurrentuser
[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File \"{app}\PrintAgent\uninstall.ps1\""; Flags: runhidden
