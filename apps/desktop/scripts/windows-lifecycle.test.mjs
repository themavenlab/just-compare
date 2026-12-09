import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packageChannel, windowsIdentity } from "./windows-identity.mjs";
import { msixManifest } from "./package-msix.mjs";

const scripts = fileURLToPath(new URL(".", import.meta.url));
const thumbprint = "A".repeat(40);
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
const windowsTest = (name, fn) =>
  test(name, { skip: process.platform !== "win32" }, fn);

test("package channels are explicit and preserve one product identity", () => {
  assert.equal(packageChannel([]), "Store");
  assert.equal(packageChannel(["--channel", "Local"]), "Local");
  assert.equal(packageChannel(["--channel", "Store"]), "Store");
  for (const args of [
    ["Local"],
    ["--channel", "local"],
    ["--channel", "Other"],
    ["--channel", "Local", "extra"],
  ])
    assert.throws(() => packageChannel(args), /Usage/);
});

windowsTest(
  "MSIX manifest reader inspects the actual archive without installing it",
  () => {
    const root = mkdtempSync(join(tmpdir(), "compare-manifest-"));
    const staging = join(root, "staging");
    mkdirSync(staging);
    writeFileSync(join(staging, "AppxManifest.xml"), msixManifest("1.0.0"));
    const archive = join(root, "fixture.msix");
    try {
      const command = `
$ErrorActionPreference = 'Stop'
. ${quote(join(scripts, "windows-common.ps1"))}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory(${quote(staging)}, ${quote(archive)})
$identity = Read-MsixIdentity ${quote(archive)}
if ($identity.Name -cne '${windowsIdentity.name}' -or
    $identity.Publisher -cne '${windowsIdentity.publisher}' -or
    $identity.Version -cne '1.0.0.0' -or
    $identity.ProcessorArchitecture -cne 'x64') { throw 'Wrong archive identity' }
Write-Output 'Manifest identity verified'
`;
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(command, "utf16le").toString("base64"),
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Manifest identity verified/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function run(script, parameters = "", overrides = "", setup = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "compare lifecycle-\u00e9'-"));
  const directory = join(root, "artifacts");
  mkdirSync(directory);
  const packagePath = join(directory, "fixture.msix");
  const evidencePath = join(directory, "local-test.json");
  const identity = windowsIdentity;
  const evidence = {
    schemaVersion: 1,
    channel: "Local",
    signed: true,
    identifier: identity.name,
    publisher: identity.publisher,
    version: identity.version,
    host: "x86_64-pc-windows-msvc",
    file: "fixture.msix",
    output: packagePath,
    certificateFile: "test.cer",
    certificateThumbprint: thumbprint,
    sha256: "B".repeat(64),
    verification: "synthetic fixture",
  };
  writeFileSync(packagePath, "synthetic package, never installed");
  writeFileSync(
    join(directory, "test.cer"),
    "synthetic certificate, never imported",
  );
  writeFileSync(evidencePath, JSON.stringify(evidence));
  const data = join(root, "settings.json");
  writeFileSync(data, "preserve");
  setup({ evidence, evidencePath, packagePath, directory });
  for (const name of [
    "package-windows.ps1",
    "install-windows.ps1",
    "cleanup-windows.ps1",
    "test-msix-install.ps1",
    "test-msix-cleanup.ps1",
  ])
    writeFileSync(join(root, name), readFileSync(join(scripts, name)));
  const mocks = `
$global:identity = '${JSON.stringify(identity)}' | ConvertFrom-Json
$global:evidencePath = ${quote(evidencePath)}
$global:packagePath = ${quote(packagePath)}
$global:directory = ${quote(directory)}
$global:registered = $false
$global:removed = $false
$global:trustRemoved = $false
$global:signed = $false
function Get-WindowsIdentity { return $global:identity }
function Assert-Administrator {}
function Get-LocalEvidencePath { return $global:evidencePath }
function Read-MsixIdentity {
  param($Path)
  [pscustomobject]@{
    Name = $global:identity.name; Publisher = $global:identity.publisher
    Version = $global:identity.version; ProcessorArchitecture = 'x64'
  }
}
function Find-WindowsSdkTool { param($Name); return "$Name.exe" }
function Get-FileHash {
  param($LiteralPath, $Algorithm)
  $hash = if ($global:signed) { '${"C".repeat(64)}' } else { '${"B".repeat(64)}' }
  [pscustomobject]@{ Hash = $hash }
}
function Get-AuthenticodeSignature {
  param($LiteralPath)
  [pscustomobject]@{ Status = 'Valid'; SignerCertificate = [pscustomobject]@{
    Thumbprint = '${thumbprint}'; Subject = $global:identity.publisher
  } }
}
function Get-Item {
  param($LiteralPath)
  if (-not $LiteralPath.StartsWith('Cert:')) { throw 'Unexpected Get-Item' }
  [pscustomobject]@{
    Thumbprint = '${thumbprint}'; Subject = $global:identity.publisher
    FriendlyName = "Local desktop test: $($global:identity.name)"
    NotAfter = (Get-Date).AddDays(30); NotBefore = (Get-Date).AddDays(-1)
    HasPrivateKey = $true
    EnhancedKeyUsageList = @([pscustomobject]@{ ObjectId = '1.3.6.1.5.5.7.3.3' })
  }
}
function Get-ChildItem {
  param($Path)
  if ($Path -ne 'Cert:\\CurrentUser\\My') { throw 'Unexpected certificate enumeration' }
  Get-Item -LiteralPath 'Cert:\\CurrentUser\\My\\${thumbprint}'
}
function New-SelfSignedCertificate { throw 'Unexpected certificate creation' }
function Export-PfxCertificate { throw 'Private-key export is forbidden' }
function Export-Certificate {
  param($Cert, $FilePath, [switch]$Force)
  Write-Host 'MOCK: public certificate exported'
  [IO.File]::WriteAllText($FilePath, 'synthetic public certificate')
}
function Invoke-Checked {
  param($Command, $Arguments)
  if ($Command -eq 'node') {
    $channel = $Arguments[-1]
    Write-Host "MOCK: build $channel"
    if ($channel -eq 'Local') {
      $build = Get-Content -LiteralPath $global:evidencePath -Raw -Encoding UTF8 | ConvertFrom-Json
      $build.signed = $false
      foreach ($property in @('file', 'certificateFile', 'certificateThumbprint')) {
        $build.PSObject.Properties.Remove($property)
      }
      [IO.File]::WriteAllText((Join-Path $global:directory 'latest-unsigned.json'), ($build | ConvertTo-Json))
    }
  } elseif ($Command -eq 'signtool.exe') {
    Write-Host "MOCK: signtool $($Arguments[0])"
    if ($Arguments[0] -eq 'sign') { $global:signed = $true }
  } else { throw 'Unexpected native command' }
}
function Get-AppxPackage {
  param($Name, $ErrorAction)
  if ($Name -cne $global:identity.name) { throw 'Wrong package query' }
  if ($global:registered -and -not $global:removed) {
    [pscustomobject]@{
      Name = $global:identity.name; Publisher = $global:identity.publisher
      Version = $global:identity.version; SignatureKind = 'Developer'; PackageFullName = 'exact-fixture-package'
    }
  }
}
function Add-AppxPackage {
  param($Path, $ErrorAction)
  if ([IO.Path]::GetFullPath($Path) -ne [IO.Path]::GetFullPath($global:packagePath)) {
    throw "Wrong install artifact: <$Path> expected <$global:packagePath>"
  }
  Write-Host 'MOCK: installed'
  $global:registered = $true
}
function Remove-AppxPackage {
  param($Package, $ErrorAction)
  if ($Package -ne 'exact-fixture-package') { throw 'Wrong uninstall target' }
  Write-Host 'MOCK: uninstalled'
  $global:removed = $true
}
function Import-Certificate {
  param($FilePath, $CertStoreLocation)
  if ($CertStoreLocation -ne 'Cert:\\LocalMachine\\TrustedPeople') { throw 'Wrong trust store' }
  Write-Host 'MOCK: trusted exact certificate'
}
function New-Object {
  param($TypeName, [Parameter(ValueFromRemainingArguments = $true)]$Arguments)
  if ($TypeName -eq 'Security.Principal.WindowsPrincipal') {
    $object = [pscustomobject]@{}
    $object | Add-Member -MemberType ScriptMethod -Name IsInRole -Value { param($Role); return $true }
    return $object
  }
  if ($TypeName -eq 'Security.Cryptography.X509Certificates.X509Certificate2') {
    $object = [pscustomobject]@{ Thumbprint = '${thumbprint}'; Subject = $global:identity.publisher }
    $object | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
    return $object
  }
  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $Arguments
}
function Remove-Item {
  param($LiteralPath, $ErrorAction, [switch]$Force)
  if ($LiteralPath -eq 'Cert:\\CurrentUser\\My\\${thumbprint}') {
    Write-Host 'MOCK: removed exact certificate'
    $global:trustRemoved = $true
    return
  }
  if ($LiteralPath.StartsWith($global:evidencePath) -and $LiteralPath.EndsWith('.tmp')) {
    Microsoft.PowerShell.Management\\Remove-Item -LiteralPath $LiteralPath -Force
    return
  }
  throw "Unexpected deletion: $LiteralPath"
}
function Test-Path {
  param($LiteralPath, $PathType)
  if ($LiteralPath.StartsWith('Cert:')) { return (-not $global:trustRemoved) }
  if ($PathType) { return (Microsoft.PowerShell.Management\\Test-Path -LiteralPath $LiteralPath -PathType $PathType) }
  Microsoft.PowerShell.Management\\Test-Path -LiteralPath $LiteralPath
}
${overrides}
`;
  writeFileSync(
    join(root, "windows-common.ps1"),
    "\ufeff" +
      readFileSync(join(scripts, "windows-common.ps1"), "utf8") +
      mocks,
  );
  try {
    const command = `$ErrorActionPreference = 'Stop'; try { & ${quote(join(root, script))} ${parameters} } catch { Write-Output $_.Exception.Message; exit 1 }`;
    const result = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(command, "utf16le").toString("base64"),
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.ifError(result.error);
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      evidence: JSON.parse(readFileSync(evidencePath, "utf8")),
      preserved: existsSync(data),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

windowsTest(
  "local install validates and registers without building or uninstalling",
  () => {
    const result = run("install-windows.ps1");
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /MOCK: signtool verify[\s\S]*MOCK: installed/);
    assert.doesNotMatch(result.output, /MOCK: (build|uninstalled|trusted)/);
  },
);

windowsTest(
  "trust is explicit and performed only for the selected public certificate",
  () => {
    const result = run("install-windows.ps1", "-TrustCertificate");
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /trusted exact certificate[\s\S]*signtool verify[\s\S]*installed/,
    );
  },
);

for (const [label, change] of [
  [
    "Store channel",
    (e) => {
      e.channel = "Store";
    },
  ],
  [
    "unsigned evidence",
    (e) => {
      e.signed = false;
    },
  ],
  [
    "wrong version",
    (e) => {
      e.version = "999.0.0.0";
    },
  ],
  [
    "wrong publisher",
    (e) => {
      e.publisher = "CN=other";
    },
  ],
  [
    "wrong identity",
    (e) => {
      e.identifier = "Other.App";
    },
  ],
  [
    "path traversal",
    (e) => {
      e.file = "..\\other.msix";
    },
  ],
  [
    "alternate data stream",
    (e) => {
      e.file = "file:other.msix";
    },
  ],
  [
    "wrong architecture",
    (e) => {
      e.host = "aarch64-pc-windows-msvc";
    },
  ],
]) {
  windowsTest(`install rejects ${label} before any change`, () => {
    const result = run(
      "install-windows.ps1",
      "-TrustCertificate",
      "",
      ({ evidence, evidencePath }) => {
        change(evidence);
        writeFileSync(evidencePath, JSON.stringify(evidence));
      },
    );
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.output, /MOCK:/);
  });
}

for (const [label, override] of [
  [
    "wrong embedded manifest",
    "function Read-MsixIdentity { [pscustomobject]@{ Name = 'Wrong.App'; Publisher = $global:identity.publisher; Version = $global:identity.version; ProcessorArchitecture = 'x64' } }",
  ],
  [
    "changed hash",
    `function Get-FileHash { [pscustomobject]@{ Hash = '${"C".repeat(64)}' } }`,
  ],
  [
    "wrong signer",
    "function Get-AuthenticodeSignature { [pscustomobject]@{ Status = 'Valid'; SignerCertificate = [pscustomobject]@{ Thumbprint = 'BAD'; Subject = $global:identity.publisher } } }",
  ],
  [
    "bad signature",
    `function Get-AuthenticodeSignature { [pscustomobject]@{ Status = 'HashMismatch'; SignerCertificate = [pscustomobject]@{ Thumbprint = '${thumbprint}'; Subject = $global:identity.publisher } } }`,
  ],
  [
    "Store installation",
    `$global:registered = $true; function Get-AppxPackage { [pscustomobject]@{ Name = $global:identity.name; Publisher = $global:identity.publisher; Version = $global:identity.version; SignatureKind = 'Store' } }`,
  ],
  [
    "downgrade",
    `function Get-AppxPackage { [pscustomobject]@{ Name = $global:identity.name; Publisher = $global:identity.publisher; Version = '999.0.0.0'; SignatureKind = 'Developer' } }`,
  ],
  [
    "unprivileged trust",
    "function Assert-Administrator { throw 'Elevation required' }",
  ],
  [
    "wrong public certificate",
    `function New-Object { $object = [pscustomobject]@{ Thumbprint = 'BAD'; Subject = $global:identity.publisher }; $object | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}; return $object }; function Assert-Administrator {}`,
  ],
]) {
  windowsTest(
    `install rejects ${label} without installing or uninstalling`,
    () => {
      const result = run("install-windows.ps1", "-TrustCertificate", override);
      assert.equal(result.status, 1, result.output);
      assert.doesNotMatch(
        result.output,
        /MOCK: (installed|uninstalled|trusted)/,
      );
    },
  );
}

windowsTest("signature verification failure never installs", () => {
  const result = run(
    "install-windows.ps1",
    "",
    "function Invoke-Checked { throw 'Signature verification failed' }",
  );
  assert.equal(result.status, 1, result.output);
  assert.doesNotMatch(result.output, /MOCK: installed/);
});

windowsTest("registration failure is reported without uninstall retry", () => {
  const result = run(
    "install-windows.ps1",
    "",
    "function Add-AppxPackage { throw 'Registration failed' }",
  );
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Registration failed/);
  assert.doesNotMatch(result.output, /MOCK: uninstalled/);
});

windowsTest("missing registered version is not reported as success", () => {
  const result = run("install-windows.ps1", "", "function Add-AppxPackage {}");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Expected exactly one installed/);
});

windowsTest(
  "cleanup previews without changing packages or certificates",
  () => {
    const result = run(
      "cleanup-windows.ps1",
      `-WhatIf -CertificateThumbprint '${thumbprint}' -CertificateStores 'CurrentUser\\My'`,
      "$global:registered = $true",
    );
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /What if:/);
    assert.doesNotMatch(result.output, /MOCK:/);
    assert.ok(result.preserved);
  },
);

windowsTest(
  "cleanup removes only the exact sideloaded package and preserves data",
  () => {
    const result = run("cleanup-windows.ps1", "", "$global:registered = $true");
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /MOCK: uninstalled/);
    assert.doesNotMatch(result.output, /removed exact certificate/);
    assert.ok(result.preserved);
  },
);

windowsTest(
  "cleanup rejects Store packages even with explicit certificate removal",
  () => {
    const result = run(
      "cleanup-windows.ps1",
      `-CertificateThumbprint '${thumbprint}' -CertificateStores 'CurrentUser\\My'`,
      `function Get-AppxPackage { [pscustomobject]@{ Name = $global:identity.name; Publisher = $global:identity.publisher; SignatureKind = 'Store' } }`,
    );
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.output, /MOCK:/);
  },
);

windowsTest("failed uninstall prevents certificate removal", () => {
  const result = run(
    "cleanup-windows.ps1",
    `-CertificateThumbprint '${thumbprint}' -CertificateStores 'CurrentUser\\My'`,
    "$global:registered = $true; function Remove-AppxPackage { throw 'Removal failed' }",
  );
  assert.equal(result.status, 1, result.output);
  assert.doesNotMatch(result.output, /removed exact certificate/);
});

windowsTest("remaining package prevents certificate removal", () => {
  const result = run(
    "cleanup-windows.ps1",
    `-CertificateThumbprint '${thumbprint}' -CertificateStores 'CurrentUser\\My'`,
    "$global:registered = $true; function Remove-AppxPackage {}",
  );
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /still registered/);
  assert.doesNotMatch(result.output, /removed exact certificate/);
});

windowsTest(
  "exact certificate cleanup also works after package removal",
  () => {
    const result = run(
      "cleanup-windows.ps1",
      `-CertificateThumbprint '${thumbprint}' -CertificateStores 'CurrentUser\\My'`,
    );
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /No matching sideloaded[\s\S]*removed exact certificate/,
    );
    assert.ok(result.preserved);
  },
);

windowsTest("mismatched certificate fails before uninstall", () => {
  const result = run(
    "cleanup-windows.ps1",
    `-CertificateThumbprint '${thumbprint}' -CertificateStores 'CurrentUser\\My'`,
    "$global:registered = $true; function Get-Item { [pscustomobject]@{ Thumbprint = 'BAD'; Subject = $global:identity.publisher } }",
  );
  assert.equal(result.status, 1, result.output);
  assert.doesNotMatch(result.output, /MOCK:/);
});

windowsTest(
  "Store packaging does not sign, export or touch certificates",
  () => {
    const result = run("package-windows.ps1", "-Channel Store");
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /MOCK: build Store/);
    assert.doesNotMatch(
      result.output,
      /signtool|certificate exported|trusted|installed/,
    );
  },
);

windowsTest(
  "Store packaging rejects local signing options before building",
  () => {
    const result = run(
      "package-windows.ps1",
      "-Channel Store -CreateCertificate",
    );
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.output, /MOCK:/);
  },
);

windowsTest(
  "Local packaging reuses a certificate and publishes signed hash evidence",
  () => {
    const result = run("package-windows.ps1");
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /build Local[\s\S]*signtool sign[\s\S]*public certificate exported/,
    );
    assert.doesNotMatch(
      result.output,
      /trusted|MOCK: installed|MOCK: uninstalled/,
    );
    assert.equal(result.evidence.signed, true);
    assert.equal(result.evidence.certificateThumbprint, thumbprint);
    assert.equal(result.evidence.sha256, "C".repeat(64));
  },
);

windowsTest(
  "local packaging requires explicit certificate creation when none exists",
  () => {
    const result = run("package-windows.ps1", "", "function Get-ChildItem {}");
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Pass -CreateCertificate/);
    assert.doesNotMatch(result.output, /MOCK:/);
  },
);

windowsTest(
  "explicit certificate creation uses a non-exportable key without trust",
  () => {
    const result = run(
      "package-windows.ps1",
      "-CreateCertificate",
      `
function Get-ChildItem {}
function New-SelfSignedCertificate {
    param($Type, $Subject, $FriendlyName, $CertStoreLocation, $KeyExportPolicy, $HashAlgorithm, $NotAfter)
    if ($KeyExportPolicy -ne 'NonExportable' -or $CertStoreLocation -ne 'Cert:\\CurrentUser\\My') {
      throw 'Unsafe certificate creation'
    }
    Write-Host 'MOCK: created non-exportable certificate'
    Get-Item -LiteralPath 'Cert:\\CurrentUser\\My\\${thumbprint}'
}`,
    );
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /created non-exportable certificate/);
    assert.doesNotMatch(
      result.output,
      /trusted|MOCK: installed|MOCK: uninstalled/,
    );
  },
);

windowsTest("signing failure preserves previous installation evidence", () => {
  const result = run(
    "package-windows.ps1",
    "",
    `
function Invoke-Checked {
    param($Command, $Arguments)
    if ($Command -eq 'node') {
      $build = Get-Content -LiteralPath $global:evidencePath -Raw -Encoding UTF8 | ConvertFrom-Json
      $build.signed = $false
      foreach ($property in @('file', 'certificateFile', 'certificateThumbprint')) {
        $build.PSObject.Properties.Remove($property)
      }
      [IO.File]::WriteAllText((Join-Path $global:directory 'latest-unsigned.json'), ($build | ConvertTo-Json))
    } else { throw 'Signing failed' }
}`,
  );
  assert.equal(result.status, 1, result.output);
  assert.equal(result.evidence.verification, "synthetic fixture");
  assert.doesNotMatch(result.output, /public certificate exported/);
});

windowsTest(
  "Local build failure preserves previous signed evidence and does not sign",
  () => {
    const result = run(
      "package-windows.ps1",
      "",
      "function Invoke-Checked { throw 'Build failed' }",
    );
    assert.equal(result.status, 1, result.output);
    assert.equal(result.evidence.verification, "synthetic fixture");
    assert.doesNotMatch(result.output, /signtool sign/);
  },
);

windowsTest("retired combined installer makes no changes", () => {
  const result = run("test-msix-install.ps1", "-SkipBuild");
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /retired/);
  assert.doesNotMatch(result.output, /MOCK:/);
});

windowsTest("legacy cleanup forwards WhatIf to safe cleanup", () => {
  const result = run(
    "test-msix-cleanup.ps1",
    "-WhatIf",
    "$global:registered = $true",
  );
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /What if:/);
  assert.doesNotMatch(result.output, /MOCK:/);
});
