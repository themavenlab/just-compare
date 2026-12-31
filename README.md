# Just Compare

**A clearer way to compare files and folders—and merge changes—on Windows.**

Just Compare is free, local-first, and private by design. Compare text, review folder differences, or resolve three-way merges without uploading files or creating an account.

<p>
  <a href="https://apps.microsoft.com/detail/9MXXWGZP2CR5"><strong>Get it from the Microsoft Store</strong></a>
  ·
  <a href="https://just-compare.themavenlab.org">Explore the website</a>
</p>

![Just Compare text comparison workspace](https://just-compare.themavenlab.org/screenshots/02-text.png)

## Made for review

| Workspace          | What you can do                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| **Text Compare**   | Review aligned text with line and character differences, edit drafts, find and replace, copy regions, and undo or redo edits. |
| **Folder Compare** | Compare local folder trees, filter changed or one-sided files, adjust comparison rules, and inspect file pairs.               |
| **3-Way Merge**    | Combine base, left, and right versions, resolve conflicts explicitly, and save a reviewed final output.                       |

Every change stays visible in context. Comparing never modifies your files, and folder copy, move, and recycle operations show a preview before anything is written.

## See it in action

<table>
  <tr>
    <td width="50%"><a href="https://just-compare.themavenlab.org/screenshots/04-folders.png"><img src="https://just-compare.themavenlab.org/screenshots/04-folders.png" alt="Paired folder trees showing changed, matching and one-sided files"></a><br><sub><b>Folders.</b> Changed, matching and one-sided files side by side.</sub></td>
    <td width="50%"><a href="https://just-compare.themavenlab.org/screenshots/05-preview.png"><img src="https://just-compare.themavenlab.org/screenshots/05-preview.png" alt="Preview of planned copy and replacement operations"></a><br><sub><b>Preview.</b> Review every planned change before applying it.</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="https://just-compare.themavenlab.org/screenshots/06-merge.png"><img src="https://just-compare.themavenlab.org/screenshots/06-merge.png" alt="Three-way merge showing base, left and right versions"></a><br><sub><b>Merge.</b> Resolve conflicts explicitly before saving.</sub></td>
    <td width="50%"><a href="https://just-compare.themavenlab.org/screenshots/01-home.png"><img src="https://just-compare.themavenlab.org/screenshots/01-home.png" alt="Just Compare home screen with recent comparisons"></a><br><sub><b>Home.</b> Start a comparison or reopen a recent one.</sub></td>
  </tr>
</table>

## Built for your desktop

- Local processing with no account, file uploads, or app telemetry
- Named sessions and recent comparisons stored on your computer
- Optional draft recovery, disabled by default
- Windows Explorer integration in supported packages
- A command-line executable for text, folder, merge, and Git workflows

## Install

Choose whichever source suits you. All of them install the same application.

### Microsoft Store (recommended)

Get it from the [Microsoft Store](https://apps.microsoft.com/detail/9MXXWGZP2CR5). The Store signs the package and keeps it up to date.

### winget

```powershell
winget install 9MXXWGZP2CR5 --source msstore
```

### Installer from GitHub

Download `just-compare-<version>-windows-x64-setup.exe` from the [latest release](https://github.com/themavenlab/just-compare/releases/latest) and run it. It installs for your user account without administrator rights, adds a Start menu shortcut, and can add the `compare` command to your `PATH` and Just Compare to the Explorer right-click menu (under **Show more options** on Windows 11). Uninstall it from **Settings > Apps**.

The installer is not code-signed, so Windows SmartScreen may warn about an unrecognized app. Choose **More info**, then **Run anyway**, if you downloaded it from this repository's releases and the checks below pass.

### Scoop

```powershell
scoop install https://raw.githubusercontent.com/themavenlab/just-compare/main/packaging/scoop/just-compare.json
```

This installs the portable build, adds the `compare` command and a Start menu shortcut, and does not add the Explorer right-click menu. Remove it with `scoop uninstall just-compare`.

### Portable download

Download `just-compare-<version>-windows-x64-portable.zip` from the [latest release](https://github.com/themavenlab/just-compare/releases/latest), extract it anywhere, and run `Just Compare.exe`. It is not code-signed either. Settings are stored in your user profile, not in the extracted folder.

### Verify a download

Each release lists SHA-256 checksums in `SHA256SUMS.txt`. Compare them with:

```powershell
Get-FileHash .\just-compare-<version>-windows-x64-setup.exe -Algorithm SHA256
```

Release files also carry a build provenance attestation, which proves that GitHub Actions built them from this repository. Verify one with the [GitHub CLI](https://cli.github.com/):

```powershell
gh attestation verify .\just-compare-<version>-windows-x64-setup.exe --repo themavenlab/just-compare
```

### Build from source

Follow the [local development guide](docs/development.md) to build the application and installer yourself.

## Requirements and limits

**Requirements:** Windows 10 build 19041 or later, or Windows 11 (x64), with the Microsoft Edge WebView2 Evergreen Runtime.

**Current limits:** text inputs up to 1 MiB and 20,000 lines per side; folder scans up to 250,000 entries per root and 100 MiB per file.

File operations are not transactions. Keep backups of important files and review each preview before approving it.

## Command-line interface

The repository includes a command-line executable for common text, folder and merge operations:

```powershell
cargo run -p compare-cli -- diff LEFT RIGHT
cargo run -p compare-cli -- folder LEFT RIGHT
cargo run -p compare-cli -- merge BASE LEFT RIGHT NEW_OUTPUT
```

Additional launch and Git integrations are available through:

```text
compare gui [ARGS]
compare git-diff LEFT RIGHT
compare git-merge BASE LEFT RIGHT OUTPUT
```

Differences return exit status `1`; CLI errors and folder scan errors return status `2`. A merge with unresolved conflicts leaves the output unchanged and returns status `1`. Run `cargo run -p compare-cli --` for the complete usage line.

## Privacy

Comparison and merge processing run on this computer. The app does not require an account or upload files for comparison. Named sessions, recent comparisons and preferences are stored locally; draft recovery is off by default.

See the [privacy policy](PRIVACY.md) for details.

## Development

The application uses React, Vite and Tauri with Rust comparison crates.

- Follow the [local development guide](docs/development.md) for prerequisites and setup.
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before making changes.
- Run the validation commands relevant to your change, as listed in the development guide.

## Support

For help or to report a concern, email [compare@themavenlab.org](mailto:compare@themavenlab.org).

## License

Just Compare is licensed under either the [MIT License](LICENSE-MIT) or the [Apache License 2.0](LICENSE-APACHE), at your option. Third-party dependencies retain their respective licenses.

The licenses cover the source code only. The Just Compare name, logo, and icons are not licensed for reuse; see [BRANDING.md](BRANDING.md) for what you can and cannot do, including how to fork the project.
