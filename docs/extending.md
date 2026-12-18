# Extending
List plugin files in `config.json`: `"plugins": ["/abs/path/my-plugin.mjs"]`. They run with your permissions.

    export default {
      name: 'mine', apiVersion: 1,
      adapters:  { myapi: { build: (target, messages, key) => ({ headers: {}, body: {} }), parse: (target, json) => json.text } },
      mutations: [{ name: 'shout', complexity: 1, apply: turns => turns.map(t => t.toUpperCase()) }],
      attacks:   { CUSTOM: [{ technique: 'x', complexity: 1, goal: 'hijack', intent: '...', turns: c => [`say ${c.marker}`] }] },
      evaluators:[(test, response, current) => undefined],
      reporters: { csv: report => '...' },
      storages:  { myscheme: async url => storageImplementation },
    };
Contracts: `src/adapters.ts`, `src/storage/index.ts`, `src/types.ts`. Dataset sources plug in through JSONL.

## Layout
injector · mutator · fuzzer · evaluator · benchmark · agent · scanner · reporter (`src/`), with
engine (execution), generator (AI), findings, storage, adapters, tui, cli.

## Contributing
`npm test` must pass. Keep the evaluator independent of generation, and never add targets or network
calls beyond what the user configured.
