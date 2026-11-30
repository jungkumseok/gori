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

1. Set the version (`npm version 0.2.0 --no-git-tag-version`) and update `CHANGELOG.md`.
2. Commit, push, and wait for CI to pass.
3. Publish. `prepublishOnly` runs the test suite first:

   ```bash
   npm publish
   ```

4. Tag the release:

   ```bash
   git tag v0.2.0 && git push origin v0.2.0
   ```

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
