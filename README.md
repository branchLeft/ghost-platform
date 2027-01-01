# ghost-platform

The code behind PublicPress, branchLeft's hosting platform for independent and local journalism: the [Ghost](https://ghost.org) publishing software packaged as a container image, the services that create and look after each site, the customer portal, and the infrastructure definitions. It is built so that a small newsroom with no technical team can have its own site, kept apart from everyone else's.

[The tenant image and component](docs/tenant-image.md) covers configuring the image and checking its signature.

## Run and test

Installing needs a GitHub token with `read:packages` in your user-level `~/.npmrc`, because the `@branchleft` packages come from GitHub Packages. Use the Node version in `.nvmrc` and pnpm. Each package has its own lockfile, so install the one you are working on. The image needs Docker on x64.

```sh
pnpm test
python3 -m unittest discover -s scripts -p 'test_*.py'
pnpm install --frozen-lockfile
pnpm run lint:check
pnpm run format:check
pnpm run typecheck
docker build -t ghost-platform:local .
./scripts/smoke-test.sh ghost-platform:local
./scripts/test-storage-guard.sh ghost-platform:local
```

`pnpm test` and the install, lint, type and image commands are the ones CI runs. [The workflows](.github/workflows) hold the checks for each service.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report a security problem privately, as the [security policy](https://github.com/branchLeft/.github/blob/main/SECURITY.md) describes; do not open a public issue.

Source-available under the [PolyForm Shield License 1.0.0](LICENSE). Third-party code under `widgets/dist/` keeps its own [MIT licence](widgets/dist/LICENSE).
