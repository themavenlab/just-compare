param(
    [Parameter(Mandatory = $true)][string]$StagingPath,
    [Parameter(Mandatory = $true)][string]$MakePriPath
)

$ErrorActionPreference = "Stop"
$config = Join-Path ([IO.Path]::GetTempPath()) ("pri-" + [guid]::NewGuid().ToString("N") + ".xml")
try {
    & $MakePriPath createconfig /cf $config /dq en-US /o /pv 10.0.0
    if ($LASTEXITCODE -ne 0) { throw "MakePri configuration failed with exit code $LASTEXITCODE." }
    if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { throw "MakePri did not create its configuration." }
    & $MakePriPath new /pr $StagingPath /cf $config `
        /mn (Join-Path $StagingPath "AppxManifest.xml") `
        /of (Join-Path $StagingPath "resources.pri") /o
    if ($LASTEXITCODE -ne 0) { throw "MakePri indexing failed with exit code $LASTEXITCODE." }
    if (-not (Test-Path -LiteralPath (Join-Path $StagingPath "resources.pri") -PathType Leaf)) { throw "MakePri did not create resources.pri." }
} finally {
    if (Test-Path -LiteralPath $config) { Remove-Item -LiteralPath $config -Force }
}
