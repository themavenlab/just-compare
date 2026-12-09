[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$CertificateThumbprint,
    [ValidateSet("CurrentUser\My", "LocalMachine\TrustedPeople")]
    [string[]]$CertificateStores = @()
)

. (Join-Path $PSScriptRoot "windows-common.ps1")
$identity = Get-WindowsIdentity
if (($CertificateStores.Count -gt 0) -ne [bool]$CertificateThumbprint) {
    throw "Specify both -CertificateThumbprint and -CertificateStores, or neither."
}
if ($CertificateThumbprint -and $CertificateThumbprint -notmatch '^[A-Fa-f0-9]{40}$') {
    throw "Invalid certificate thumbprint."
}
$certificates = @()
foreach ($store in ($CertificateStores | Select-Object -Unique)) {
    if ($store -eq "LocalMachine\TrustedPeople") { Assert-Administrator }
    $path = "Cert:\$store\$CertificateThumbprint"
    $cert = Get-Item -LiteralPath $path
    if ($cert.Thumbprint -ine $CertificateThumbprint -or $cert.Subject -cne $identity.publisher) {
        throw "Certificate does not match the exact requested thumbprint and product publisher."
    }
    $certificates += $path
}
$packages = @(Get-AppxPackage -Name $identity.name -ErrorAction Stop |
    Where-Object { $_.Name -ceq $identity.name })
foreach ($package in $packages) { Assert-LocalPackage $package $identity }
Write-Warning "Disable Explorer commands from the installed app and close it before uninstalling. This helper never deletes registry keys or app data."
if ($packages.Count -eq 0) { Write-Host "No matching sideloaded MSIX is installed for the current user." }
foreach ($package in $packages) {
    if ($PSCmdlet.ShouldProcess($package.PackageFullName, "Uninstall sideloaded MSIX for the current user")) {
        Remove-AppxPackage -Package $package.PackageFullName -ErrorAction Stop
        if (Get-AppxPackage -Name $identity.name -ErrorAction Stop |
            Where-Object { $_.PackageFullName -ceq $package.PackageFullName }) {
            throw "MSIX package is still registered after removal. Certificates were not removed."
        }
    } elseif (-not $WhatIfPreference) {
        Write-Host "Uninstall declined; certificate cleanup was not performed."
        return
    }
}
foreach ($path in $certificates) {
    if ($PSCmdlet.ShouldProcess($path, "Remove this exact test certificate; other signed packages may depend on it")) {
        Remove-Item -LiteralPath $path -ErrorAction Stop
        if (Test-Path -LiteralPath $path) { throw "Certificate remains after removal: $path" }
    }
}
Write-Host "Cleanup finished. This script did not delete settings, recovery data, Explorer entries, package artifacts or certificate files. Windows may remove package-managed data during uninstall."
