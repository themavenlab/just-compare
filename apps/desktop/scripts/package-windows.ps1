param(
    [ValidateSet("Local", "Store")][string]$Channel = "Local",
    [string]$CertificateThumbprint,
    [switch]$CreateCertificate
)

. (Join-Path $PSScriptRoot "windows-common.ps1")
$identity = Get-WindowsIdentity
if ($Channel -eq "Store") {
    if ($CertificateThumbprint -or $CreateCertificate) { throw "Store packaging does not accept local signing options." }
    Invoke-Checked "node" @((Join-Path $PSScriptRoot "package-msix.mjs"), "--channel", "Store")
    return
}
$cert = Get-TestCertificate $identity $CertificateThumbprint -Create:$CreateCertificate
$signTool = Find-WindowsSdkTool "signtool"
Invoke-Checked "node" @((Join-Path $PSScriptRoot "package-msix.mjs"), "--channel", "Local")
$directory = Split-Path -Parent (Get-LocalEvidencePath)
$build = Get-Content -LiteralPath (Join-Path $directory "latest-unsigned.json") -Raw -Encoding UTF8 | ConvertFrom-Json
if ($build.channel -cne "Local" -or $build.signed -ne $false -or
    $build.identifier -cne $identity.name -or $build.publisher -cne $identity.publisher -or
    $build.version -cne $identity.version -or
    [IO.Path]::GetDirectoryName($build.output) -ine $directory -or
    [IO.Path]::GetExtension($build.output) -ine ".msix") {
    throw "Unsigned build evidence is invalid."
}
if ((Get-FileHash -LiteralPath $build.output -Algorithm SHA256).Hash -ine $build.sha256) {
    throw "Unsigned package hash differs from build evidence."
}
Invoke-Checked $signTool @("sign", "/fd", "SHA256", "/sha1", $cert.Thumbprint, "/s", "My", $build.output)
$signature = Get-AuthenticodeSignature -LiteralPath $build.output
if (-not $signature.SignerCertificate -or $signature.SignerCertificate.Thumbprint -ine $cert.Thumbprint -or
    $signature.SignerCertificate.Subject -cne $identity.publisher) {
    throw "Package does not carry the requested local signing certificate."
}
$certificateFile = "local-$($cert.Thumbprint).cer"
Export-Certificate -Cert $cert -FilePath (Join-Path $directory $certificateFile) -Force | Out-Null
$build.signed = $true
$build.sha256 = (Get-FileHash -LiteralPath $build.output -Algorithm SHA256).Hash
$build.verification = "Locally signed package only; installation and installed-app behavior remain unverified."
$build | Add-Member -NotePropertyName file -NotePropertyValue ([IO.Path]::GetFileName($build.output))
$build | Add-Member -NotePropertyName certificateFile -NotePropertyValue $certificateFile
$build | Add-Member -NotePropertyName certificateThumbprint -NotePropertyValue $cert.Thumbprint
$evidencePath = Get-LocalEvidencePath
$temporary = "$evidencePath.$([guid]::NewGuid().ToString('N')).tmp"
try {
    [IO.File]::WriteAllText($temporary, ($build | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
    Read-LocalEvidence $temporary $identity | Out-Null
    [IO.File]::WriteAllText("$($build.output).json", ($build | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
    Move-Item -LiteralPath $temporary -Destination $evidencePath -Force
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
}
Write-Host "Local MSIX signed. No installation or certificate trust was changed. Evidence: $evidencePath"
