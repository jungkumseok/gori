# Releasing

The repository publishes two packages, each with its own version and changelog:

| Package | Registry | Version in | Changelog | Tag |
| --- | --- | --- | --- | --- |
| `gori-server` (server, Node.js client, CLI) | npm | `package.json` | [CHANGELOG.md](CHANGELOG.md) | `v0.1.0` |
| `gori` (Python client) | PyPI | `python/pyproject.toml` and `python/src/gori/__init__.py` | [python/CHANGELOG.md](python/CHANGELOG.md) | `python-v0.1.0` |

A registry never accepts the same version twice, even after it is deleted, so a broken release
is fixed with a new version. Until 1.0, a minor version (0.2, 0.3) may include breaking changes;
list them in the changelog.

## npm: `gori-server`

Publishing runs in GitHub Actions ([publish-npm.yml](.github/workflows/publish-npm.yml)) with
[Trusted Publishing](https://docs.npmjs.com/trusted-publishers): npm trusts that workflow in this
repository, so there is no npm token to store, renew or leak.

### One-time setup

1. On npmjs.com, open the `gori-server` package → Settings → Trusted Publisher, choose GitHub
   Actions, and enter:
   - Organization or user: `jungkumseok`
   - Repository: `gori`
   - Workflow filename: `publish-npm.yml`
   - Environment name: `npm`
   - Allowed actions: allow `npm publish`. New trusted publishers allow only `npm stage publish`
     unless you change this, and the workflow runs `npm publish`.

   Complete the first release through the workflow within 2 days of saving this, or npm drops the
   trusted publisher and you have to add it again. npm doesn't check the fields when you save them,
   and they are case-sensitive: a typo shows up only as a failed publish.
2. On GitHub, open Settings → Environments and create `npm`. GitHub would create it on first use,
   but creating it first lets you add protection rules, for example requiring your approval before
   each upload, or allowing only tags that match `v*`.
3. Optionally, once a release has gone through the workflow, go back to the package's Settings and
   under Publishing access choose to require two-factor authentication and disallow tokens. Trusted
   Publishing keeps working, and nobody can publish with a stolen token.

### Each release

1. Set the version (`npm version 0.4.0 --no-git-tag-version`) and update `CHANGELOG.md`.
2. Commit, push, and wait for CI to pass.
3. Optionally, try it without publishing: Actions → Publish npm package → Run workflow. It runs
   everything up to `npm publish --dry-run`.
4. Tag the release. The push starts the upload to npm:

   ```bash
   git tag v0.4.0 && git push origin v0.4.0
   ```

Before uploading, the workflow checks that the tag matches the version in `package.json`, and runs
the typecheck and the test suite. If any of that fails, nothing is uploaded; fix it, delete the tag
(`git push origin :v0.4.0`, `git tag -d v0.4.0`), and tag again. The package gets a provenance
statement automatically, linking it to the workflow run that built it. A prerelease version such as
`0.4.0-rc.1` is published under the `next` dist-tag, so `npm install gori-server` keeps installing
the latest release.

To publish by hand instead, for example if GitHub Actions is down: `npm login`, then
`npm publish`, which runs the test suite first.

## PyPI: `gori`

Publishing runs in GitHub Actions ([publish-python.yml](.github/workflows/publish-python.yml)) with
[Trusted Publishing](https://docs.pypi.org/trusted-publishers/): PyPI trusts that workflow in this
repository, so there is no API token to store or leak.

### One-time setup

1. On PyPI, open Your account → Publishing, and add a pending publisher (it becomes the project's
   trusted publisher on the first upload):
   - PyPI project name: `gori`
   - Owner: `jungkumseok`
   - Repository name: `gori`
   - Workflow name: `publish-python.yml`
   - Environment name: `pypi`
2. Optionally, do the same on [TestPyPI](https://test.pypi.org), with the environment name
   `testpypi`, to be able to try a release there first.
3. On GitHub, open Settings → Environments and create `pypi` (and `testpypi`). GitHub would create
   them on first use, but creating them first lets you add protection rules, for example requiring
   your approval before each upload, or allowing only tags that match `python-v*`.

### Each release

1. Set the version in `python/pyproject.toml` and in `__version__` in
   `python/src/gori/__init__.py`, and update `python/CHANGELOG.md`.
2. Commit, push, and wait for CI to pass.
3. Optionally, try it on TestPyPI: Actions → Publish Python package → Run workflow. Then check
   that it installs:

   ```bash
   pip install --index-url https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ gori==0.2.0
   ```

4. Tag the release. The push starts the upload to PyPI:

   ```bash
   git tag python-v0.2.0 && git push origin python-v0.2.0
   ```

Before uploading, the workflow checks that the tag matches the version in `pyproject.toml` and
`__version__`, builds the sdist and the wheel, checks them with `twine check`, and runs the test
suite against the built wheel. If any of that fails, nothing is uploaded; fix it, delete the tag
(`git push origin :python-v0.2.0`, `git tag -d python-v0.2.0`), and tag again.
