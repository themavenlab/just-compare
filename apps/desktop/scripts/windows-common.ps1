$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Invoke-Checked {
    param([string]$Command, [string[]]$Arguments)
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($Command)) failed with exit code $LASTEXITCODE." }
}

function Get-WindowsIdentity {
    $json = & node (Join-Path $PSScriptRoot "windows-identity.mjs")
    if ($LASTEXITCODE -ne 0) { throw "Windows identity validation failed." }
    return ($json | ConvertFrom-Json)
}

function Find-WindowsSdkTool {
    param([string]$Name)
    $sdk = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
    $versions = Get-ChildItem -LiteralPath $sdk -Directory |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
        Sort-Object { [version]$_.Name } -Descending
    foreach ($version in $versions) {
        $tool = Join-Path $version.FullName "x64\$Name.exe"
        if (Test-Path -LiteralPath $tool -PathType Leaf) { return $tool }
    }
    throw "$Name.exe not found. Install the Windows SDK packaging tools."
}

function Assert-Administrator {
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $admin) { throw "Machine certificate trust requires an elevated PowerShell under the same Windows account." }
}

function Get-TestCertificate {
    param($Identity, [string]$Thumbprint, [switch]$Create)
    $friendlyName = "Local desktop test: $($Identity.name)"
    if ($Thumbprint) {
        if ($Thumbprint -notmatch '^[A-Fa-f0-9]{40}$') { throw "Invalid certificate thumbprint." }
        $cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint"
    } else {
        $cert = Get-ChildItem Cert:\CurrentUser\My |
            Where-Object {
                $_.FriendlyName -eq $friendlyName -and
                $_.Subject -eq $Identity.publisher -and
                $_.NotAfter -gt (Get-Date).AddDays(1) -and $_.HasPrivateKey
            } | Sort-Object NotAfter -Descending | Select-Object -First 1
        if (-not $cert) {
            if (-not $Create) { throw "No local test certificate. Pass -CreateCertificate or -CertificateThumbprint." }
            $cert = New-SelfSignedCertificate -Type CodeSigningCert `
                -Subject $Identity.publisher -FriendlyName $friendlyName `
                -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable `
                -HashAlgorithm SHA256 -NotAfter (Get-Date).AddYears(1)
        }
    }
    if ($cert.Subject -ne $Identity.publisher -or -not $cert.HasPrivateKey -or
        $cert.NotAfter -le (Get-Date) -or $cert.NotBefore -gt (Get-Date) -or
        -not ($cert.EnhancedKeyUsageList | Where-Object { $_.ObjectId -eq "1.3.6.1.5.5.7.3.3" })) {
        throw "Certificate must be valid, have a private key and code-signing EKU, and match the publisher."
    }
    return $cert
}

function Get-LocalEvidencePath {
    $root = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
    return (Join-Path $root "artifacts\windows\local\local-test.json")
}

function Read-MsixIdentity {
    param([string]$Path)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entry = $archive.GetEntry("AppxManifest.xml")
        if (-not $entry -or $entry.Length -gt 1048576) { throw "Missing or oversized MSIX manifest." }
        $reader = New-Object IO.StreamReader ($entry.Open())
        try { [xml]$manifest = $reader.ReadToEnd() } finally { $reader.Dispose() }
        return $manifest.Package.Identity
    } finally { $archive.Dispose() }
}

function Read-LocalEvidence {
    param([string]$Path, $Identity)
    $evidence = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($evidence.schemaVersion -ne 1 -or $evidence.channel -cne "Local" -or
        $evidence.signed -isnot [bool] -or -not $evidence.signed -or
        $evidence.identifier -cne $Identity.name -or $evidence.publisher -cne $Identity.publisher -or
        $evidence.version -cne $Identity.version -or $evidence.host -cne "x86_64-pc-windows-msvc" -or
        $evidence.sha256 -notmatch '^[A-Fa-f0-9]{64}$' -or
        $evidence.certificateThumbprint -notmatch '^[A-Fa-f0-9]{40}$') {
        throw "Local package evidence does not match the current identity/version or signed Local channel. Rebuild first."
    }
    $directory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))
    foreach ($name in @($evidence.file, $evidence.certificateFile)) {
        if (-not $name -or [IO.Path]::GetFileName($name) -cne $name -or $name.Contains(":") -or $name -in @(".", "..")) {
            throw "Invalid evidence filename."
        }
    }
    if ([IO.Path]::GetExtension($evidence.file) -ine ".msix" -or
        [IO.Path]::GetExtension($evidence.certificateFile) -ine ".cer") {
        throw "Invalid evidence artifact extensions."
    }
    $package = Join-Path $directory $evidence.file
    if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -ine $evidence.sha256) {
        throw "Package hash differs from build evidence. Rebuild first."
    }
    $manifest = Read-MsixIdentity $package
    if ($manifest.Name -cne $Identity.name -or $manifest.Publisher -cne $Identity.publisher -or
        $manifest.Version -cne $Identity.version -or $manifest.ProcessorArchitecture -cne "x64") {
        throw "MSIX manifest identity/version/architecture differs from the current product."
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $package
    if (-not $signature.SignerCertificate -or
        $signature.SignerCertificate.Thumbprint -ine $evidence.certificateThumbprint -or
        $signature.SignerCertificate.Subject -cne $Identity.publisher -or
        $signature.Status -notin @("Valid", "NotTrusted", "UnknownError")) {
        throw "Package signature does not match the recorded local signer."
    }
    return [pscustomobject]@{
        Evidence = $evidence
        Package = $package
        Certificate = (Join-Path $directory $evidence.certificateFile)
    }
}

function Assert-LocalPackage {
    param($Package, $Identity)
    if ($Package.Name -cne $Identity.name -or $Package.Publisher -cne $Identity.publisher) {
        throw "Installed package identity/publisher differs from the configured product."
    }
    if ([string]$Package.SignatureKind -cne "Developer") {
        throw "The installed package is not a sideloaded Developer package. This helper will not replace or remove a Store package. Use Windows installed-app settings to switch channels explicitly."
    }
}
