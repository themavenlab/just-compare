param(
    [string]$EvidencePath,
    [switch]$TrustCertificate
)

. (Join-Path $PSScriptRoot "windows-common.ps1")
$identity = Get-WindowsIdentity
if (-not $EvidencePath) { $EvidencePath = Get-LocalEvidencePath }
$local = Read-LocalEvidence $EvidencePath $identity
$installed = @(Get-AppxPackage -Name $identity.name -ErrorAction Stop |
    Where-Object { $_.Name -ceq $identity.name })
foreach ($package in $installed) {
    Assert-LocalPackage $package $identity
    if ([version]$package.Version -gt [version]$identity.version) {
        throw "Installed version is newer. Downgrades require an explicit uninstall; no changes were made."
    }
}
if ($TrustCertificate) {
    Assert-Administrator
    $certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2 $local.Certificate
    try {
        if ($certificate.Thumbprint -ine $local.Evidence.certificateThumbprint -or
            $certificate.Subject -cne $identity.publisher) {
            throw "Public certificate differs from package evidence."
        }
    } finally { $certificate.Dispose() }
    Import-Certificate -FilePath $local.Certificate -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
}
Invoke-Checked (Find-WindowsSdkTool "signtool") @("verify", "/pa", $local.Package)
Add-AppxPackage -Path $local.Package -ErrorAction Stop
$registered = @(Get-AppxPackage -Name $identity.name -ErrorAction Stop |
    Where-Object { $_.Name -ceq $identity.name })
if ($registered.Count -ne 1) { throw "Expected exactly one installed package after registration." }
Assert-LocalPackage $registered[0] $identity
if ([string]$registered[0].Version -cne $identity.version) {
    throw "Requested MSIX version was not registered."
}
Write-Host "Local MSIX registered. Launch Just Compare from Start to verify the installed app."
