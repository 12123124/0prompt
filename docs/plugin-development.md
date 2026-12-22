# Plugin development

The existing plugin mechanism is documented in [Extending](extending.md) (see `docs/extending.md`); plugin files execute in the current Node.js process and therefore run with the permissions of the 0prompt process.

The new platform adapter registry is currently a reviewed, static allow-list in `src/platform/adapters.ts`. It intentionally does not load arbitrary third-party adapter code. A supported external SDK with capability manifests, signatures, permissions and execution isolation is not yet available. Until then, add adapters as reviewed source changes and keep their executable and argument mapping fixed in code.
