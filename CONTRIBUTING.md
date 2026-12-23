# Contributing

Changes reach `main` through a pull request. Direct pushes and force-pushes are blocked.

1. Fork the repository and create a branch in your fork.
2. Make the change, with a test that fails without it.
3. Run the checks (Node 20 or later):

   ```bash
   npm ci
   npm test
   npm run lint
   ```

4. Add a line under "Unreleased" in [CHANGELOG.md](./CHANGELOG.md) if users will notice the change.
5. Open a pull request against `main` and say what changes and why.

The `ci` check must pass, and only the owner ([@emre-t808](https://github.com/emre-t808)) approves and merges. On your first pull request, CI starts
after a maintainer approves the run.

For a larger change, open an issue first so we can agree on the approach.
