# Dependencies

| Package                                                       | License          | Source                                                                                                                            |
| ------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| code-inventory (runtime analysis engine)                      | MIT              | https://github.com/Huldoser/code-inventory                                                                                        |
| typescript (transitive via code-inventory and dev build)      | Apache-2.0       | https://github.com/microsoft/TypeScript                                                                                           |
| picomatch (transitive via code-inventory)                     | MIT              | https://github.com/micromatch/picomatch                                                                                           |
| @types/node                                                   | MIT              | https://github.com/DefinitelyTyped/DefinitelyTyped                                                                                |
| vitest and its workspace packages                             | MIT              | https://github.com/vitest-dev/vitest                                                                                              |
| prettier                                                      | MIT              | https://github.com/prettier/prettier                                                                                              |
| eslint, typescript-eslint, @typescript/typescript6 (dev lint) | MIT / Apache-2.0 | https://github.com/eslint/eslint; https://github.com/typescript-eslint/typescript-eslint; https://github.com/microsoft/TypeScript |
| ajv (dev schema validation in tests)                          | MIT              | https://github.com/ajv-validator/ajv                                                                                              |
| @changesets/cli and @changesets/changelog-github              | MIT              | https://github.com/changesets/changesets                                                                                          |

The lockfile records exact versions, integrity hashes, and licenses for transitive dependencies. Installation uses
`--ignore-scripts`.

The only runtime dependency of `code-inventory-mcp` is `code-inventory`. `@typescript/typescript6` is kept as a
development-only dependency used solely by `eslint.config.js` while `typescript-eslint` 8.x tracks native TypeScript 7
support; it is not installed by consumers of `code-inventory-mcp`.

This records dependency licenses only. The project's own code is MIT licensed; see [LICENSE](LICENSE).
