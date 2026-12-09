[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$CertificateThumbprint,
    [ValidateSet("CurrentUser\My", "LocalMachine\TrustedPeople")]
    [string[]]$CertificateStores = @()
)

$ErrorActionPreference = "Stop"
Write-Warning "Use npm run cleanup:windows. This compatibility wrapper now preserves data, registry entries and certificates unless exact certificate removal is requested."
& (Join-Path $PSScriptRoot "cleanup-windows.ps1") @PSBoundParameters
