param(
    [switch]$SkipBuild
)

throw "The combined build/sign/trust/install helper is retired. Run npm run package:windows -- -CreateCertificate, then npm run install:windows -- -TrustCertificate from an elevated shell under the same Windows account. Subsequent installs can omit -TrustCertificate. Nothing was changed."
