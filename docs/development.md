# Local development

## Prerequisites

- Node.js `22.17.0` and npm `11.7.0`; see [`.node-version`](../.node-version) and [`package.json`](../package.json).
- The Rust toolchain declared in [`rust-toolchain.toml`](../rust-toolchain.toml).
- The [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform.
- On Windows, Visual Studio's **Desktop development with C++** workload with MSVC and a Windows SDK, plus the WebView2 Evergreen Runtime.

The Windows x64 MSVC toolchain is the standard local development environment. Other platforms have not been certified. Restart your terminal or editor after installing tools so the updated PATH is available.

## Run the application

From the repository root in PowerShell, run:

```powershell
node --version
npm --version
rustup show active-toolchain
rustc -vV
cargo --version
npm ci
npm run desktop:dev
```

Run each command after the previous one succeeds. The first build may take several minutes. `npm run desktop:dev` starts the Vite server and native Tauri application; stop it with Ctrl+C. `npm run dev` starts only a browser preview and cannot exercise native filesystem operations.

If Rust tools are unavailable after installation, restart your terminal or check that `$env:USERPROFILE\.cargo\bin` is on PATH. The Vite development server uses port 1420; avoid stopping a process you do not own.

## Desktop source layout

The React source is in `apps/desktop/src`. The `app/` directory contains the application shell and Home screen; `workflows/` groups the shared comparison workspace and its text and folder views; `components/` contains reusable controls; `features/` contains session helpers; and `lib/` contains shared API and comparison utilities. Tests live alongside their modules. The entry point and shared stylesheet remain at the source root.

## Validation

Run the checks relevant to your change from the repository root:

```powershell
npm run check
npm run lint
npm run format:check
npm test
npm run build
npm run test:packaging --workspace apps/desktop
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo fmt --manifest-path apps\desktop\src-tauri\Cargo.toml -- --check
cargo clippy --manifest-path apps\desktop\src-tauri\Cargo.toml --locked -- -D warnings
```

Run native desktop regressions only with disposable test data. These require a freshly built executable with embedded assets:

```powershell
npm run build
cargo build --workspace --locked
cargo build --manifest-path apps\desktop\src-tauri\Cargo.toml --locked --features tauri/custom-protocol
npm run test:native --workspace apps/desktop
```

Other native test scripts are listed in [`apps/desktop/package.json`](../apps/desktop/package.json). Run native suites sequentially because they share a WebView2 profile. Set `COMPARE_TEST_DESKTOP` to an alternate embedded-assets debug executable built from the current source when necessary. The harness checks for a debug-build marker before launching and verifies each connected instance before controlling its window. This marker is a safeguard against accidentally selecting a production build, not a trust check for an untrusted executable. If startup or cleanup fails, the harness reports it rather than forcibly terminating an unverified process; inspect any remaining test process before removing its temporary data.

## Windows packaging

`npm run package:msix` builds a fresh unsigned Store-channel Windows MSIX and provenance sidecar in `artifacts/windows/store`, including generated icon variants, a Windows resource index, and the Explorer handler. Packaging requires the x64 MSVC Rust toolchain and Windows SDK MakeAppx and MakePri tools. It does not sign, install, or publish the package.

`npm run package:windows -- -Channel Store` uses the same unsigned pipeline. The default Local channel signs a separate package using an existing matching code-signing certificate; creating one requires `-CreateCertificate`. Local signing also requires SignTool and exports the public certificate, but does not install or change trust. `npm run install:windows` installs only a validated Local artifact; `-TrustCertificate` additionally requires elevation and explicitly changes machine trust. `npm run cleanup:windows -- -WhatIf` previews removal; without `-WhatIf`, it removes the matching sideloaded package. Certificate removal requires an explicit thumbprint and store. These commands refuse Store-installed packages and do not deliberately delete settings, though Windows may remove package-managed data.

Local and Store builds share the product identity, settings, and Explorer registration; a local installation is **not** an isolated development profile. Back up necessary data and disable Explorer integration before changing channels. Review the scripts and artifacts before signing, trusting, installing, or removing anything. A successful build or mocked lifecycle test alone does not establish installation, upgrade, certification, or Store delivery.

The separate `npm run package:windows --workspace apps/desktop` creates a portable archive from previously built release executables. It checks extracted executable hashes and runs a disposable CLI comparison, but does not launch or validate the packaged desktop application.

When a WebView2 loader DLL is included, Windows packages also include its [license notice](../licenses/webview2-loader.txt).

## Releasing

Releases are cut from `main` by a version commit followed by a tag.

1. Run `npm run version:set -- X.Y.Z` to update every version file. Versions are `major.minor.patch` only.
2. Optionally add release notes in `docs/release-notes/vX.Y.Z.md`. The workflow reads this file from the tagged commit, so it must be committed together with the version bump before you tag; adding it later has no effect. Without this file, GitHub generates the notes from merged commits. The release page text can still be edited afterwards.
3. Commit the result as `chore: release X.Y.Z` and push it to `main`. Wait for the Windows validation check to pass.
4. Create and push the tag `vX.Y.Z` on that commit.

The tag starts the [Release workflow](../.github/workflows/release.yml). It confirms that the tag matches the application version, that the commit is on `main`, and that the Windows validation check passed for it. It then builds the unsigned Store MSIX package, the portable zip and the installer, writes SHA-256 checksums, records build provenance attestations, and creates the GitHub release with the installer, portable zip and `SHA256SUMS.txt` attached. The unsigned MSIX is kept as a workflow artifact; it is the file to upload to Partner Center and is not installable by end users. Running the workflow manually from the Actions tab builds and uploads the files without publishing a release, which is a way to test the pipeline.

## Windows installer

`apps/desktop/installer/just-compare.iss` is an [Inno Setup](https://jrsoftware.org/isinfo.php) script for an unsigned, per-user installer. It packages the folder created by `npm run package:windows --workspace apps/desktop`, so build that first (it expects the release binaries from `npm run package:msix` or an equivalent release build). Then compile the installer:

```powershell
ISCC /DAppVersion=X.Y.Z /DSourceDir=<package folder> apps\desktop\installer\just-compare.iss
```

The installer needs no administrator rights, adds a Start menu shortcut, and offers to add the `compare` command to the user `PATH` (setting `COMPARE_DESKTOP`) and to add the classic Explorer right-click menu. The application owns its per-user Explorer keys, so the installer runs `Just Compare.exe --register-shell` to create them and `--unregister-shell` on uninstall to remove them, then removes the `PATH` entry and `COMPARE_DESKTOP`. It does not delete user settings. Users can also toggle the menu later in Settings. The Windows 11 modern context menu needs package identity, so it is only available from the Store package; the installer's menu appears under **Show more options**.
