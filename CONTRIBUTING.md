# Contributing to Just Compare

Thank you for helping improve Just Compare. For setup and validation commands, see the [local development guide](docs/development.md).

## Before starting

For a significant change, open an issue to discuss the scope and approach. Use the [bug report](.github/ISSUE_TEMPLATE/bug-report.yml) or [feature request](.github/ISSUE_TEMPLATE/feature-request.yml) form when appropriate. Propose dependency additions, license changes, and breaking interface or data-format changes before implementing them.

Use synthetic examples in public reports. Do not post private file contents, credentials, or security details in issues or pull requests. Report security concerns to [compare@themavenlab.org](mailto:compare@themavenlab.org).

## Development principles

- Preserve data safety: comparisons must not modify source files, and file operations must remain explicit and respect existing safeguards.
- Keep changes focused and include applicable tests and documentation.
- Use disposable files and folders when testing file operations.
- Report the checks actually run, their results, and any limitations.
- Do not claim platform support or release readiness without corresponding evidence.

## Formatting and hooks

`npm install` installs Git hooks. Before each commit, staged files are formatted with Prettier (including import ordering), fixed with ESLint, and Rust files are formatted with rustfmt. Before each push, formatting, lint, type checks, and Clippy run. Run `npm run format` to format everything manually. CI enforces the same checks on pull requests.

## Commit messages

Use the Conventional Commit format for commit subjects:

```text
<type>(<scope>): <imperative summary>
```

Keep the subject under 72 characters where practical, and omit the scope for repository-wide changes. Use a component name for the scope, such as `text`, `folder`, or `desktop`. Common types are `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, and `revert`.

Keep each commit focused and independently reviewable; include related tests and documentation with the change. For non-trivial commits, explain the motivation, important changes, and actual validation using this format:

```text
fix(folder): correct operation preview

- Why:
  - Describe the problem and its user impact.
- Changes:
  - Summarize the fix and any compatibility or data-safety effects.
- Validation:
  - List the checks run, results, and any relevant limitations.

Refs: #123
```

Use real issue numbers only; omit the footer when there is no related issue. Use `Closes #123` only when the change completes that issue. For a breaking change, append `!` after the type or scope and add a `BREAKING CHANGE:` footer describing the impact and migration. A genuinely trivial change may use only the subject and applicable footers.

Do not include credentials, private file contents, local machine paths, or unverified test results in commit messages.

## Pull requests

Use the [pull request template](.github/pull_request_template.md) to describe the change, validation, compatibility effects, and remaining work. Use a Conventional Commit subject for the pull request title as well.

## Branches

`main` is always releasable and protected. Create a short-lived branch from `main` for each change, named with the commit type, such as `feat/folder-filters`, `fix/pdf-scroll`, or `chore/update-deps`. Open a pull request against `main`; the Windows validation check must pass before it can merge. Pull requests are merged with rebase and merge, so each commit lands individually and history stays linear. Keep each commit focused, with a Conventional Commit subject, as described above.

## Versions and releases

Releases use [Semantic Versioning](https://semver.org) (`MAJOR.MINOR.PATCH`), chosen from the Conventional Commit types since the last release:

- `fix` and `perf` commits are a patch release.
- `feat` commits are a minor release.
- A breaking change (`!` or a `BREAKING CHANGE:` footer) is a major release.
- `docs`, `ci`, `build`, `test`, `refactor`, and `chore` commits do not need a release on their own.

Maintainers publish releases from `main` by following [Releasing](docs/development.md#releasing). For an urgent fix to an already released version while `main` contains unreleased work, create `release/X.Y.Z` from the release tag, apply the fix there, push it, and tag the patch release from that branch once validation passes; then bring the same fix to `main`.

## Name and logo

Contributions to the source code are made under the project's licenses. The name, logo, and icons are not, so do not add or change them in a pull request without agreeing it first. See [BRANDING.md](BRANDING.md).
