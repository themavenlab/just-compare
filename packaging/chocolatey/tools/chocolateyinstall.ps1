$ErrorActionPreference = 'Stop'

$packageArgs = @{
  packageName    = $env:ChocolateyPackageName
  fileType       = 'exe'
  url64bit       = 'https://github.com/themavenlab/just-compare/releases/download/v1.1.1/just-compare-1.1.1-windows-x64-setup.exe'
  checksum64     = '9344c1f5692a32b62796be9951179f10b4a7492ca7ea23b73476f94fb3d2dbd1'
  checksumType64 = 'sha256'
  silentArgs     = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /TASKS="cli,explorer" /LOG="' + (Join-Path $env:TEMP "$($env:ChocolateyPackageName).$($env:ChocolateyPackageVersion).install.log") + '"'
  validExitCodes = @(0)
}

Install-ChocolateyPackage @packageArgs