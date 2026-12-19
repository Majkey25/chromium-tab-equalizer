# Contributing to Chromium Tab Equalizer

Anyone can contribute code, tests, documentation and fixes. You do not need collaborator access.

## Before you start

Search existing issues and PRs. For a small fix, fork the repository, branch from `main`, and open a PR. For a new feature, a permission change or a substantial redesign, open an issue first and agree on the scope with a maintainer.

## Build and verify

Start with the [README](README.md) for the applicable setup and distribution. Test the changed behavior and check one nearby case that should stay the same. Add a regression test when practical.

For an audio change, play one synthetic tone in two tabs and show that adjusting one tab leaves the other unaffected.

### Project-specific checks and constraints

### Local setup

Requirements:

- Node.js 22+
- Python 3
- Chrome, Chromium, Brave, or Chromium for Testing for browser integration tests

Run the fast checks:

```sh
npm run check
npm run test:unit
```

Run the real unpacked-extension browser test:

```sh
BROWSER_PATH="/path/to/chromium" npm run test:browser
```

Build a deterministic release package:

```sh
python3 scripts/package.py
```

### Pull requests

A good PR should:

- solve one clear problem
- include or update regression coverage when behavior changes
- preserve the minimal-permission/privacy model
- avoid new runtime dependencies unless they are clearly justified
- keep README or other documentation in sync with user-visible changes
- pass CI before merge

Use concise commit messages that describe the change rather than the implementation process.

### Testing expectations

For logic changes, add a failing regression test first when practical, then implement the fix and verify the full relevant test suite.

For audio-path changes, automated tests are necessary but not sufficient to judge audible quality. Include a manual smoke result when the change can alter audible behavior.

For UI changes, verify both light and dark color schemes and keyboard focus states where relevant.

### Scope

This project intentionally targets Chromium MV3 browsers and avoids telemetry, accounts, cloud services, and broad host permissions. Changes that weaken those boundaries need strong justification.

### Code of conduct

Participation in this project is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## What to put in the PR

Submit one reviewable change. Explain the problem, link the issue if there is one, and describe the observed result before and after the change. List commands or manual steps and their results, not just “tested.” Name anything you could not verify. Do not mix in unrelated refactors or generated files.

## Review and AI-assisted work

A human maintainer reviews external contributions and decides what merges. Passing checks alone is not approval. You are responsible for every line you submit, including AI-assisted changes: read the diff, run the relevant checks yourself and respond to review. Please do not send speculative bulk fixes or repeated variants of the same PR.

## Security and licensing

Report sensitive issues privately as described in [SECURITY.md](SECURITY.md).

Use synthetic or public fixtures. Remove credentials, signing files and personal data from logs and screenshots. Only submit material you have the right to contribute under the repository’s applicable terms. The [MIT license](LICENSE) covers the project’s original work; third-party code and assets keep their own licenses and attribution.
