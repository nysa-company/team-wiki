# Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on the approach.

- Set up and run the tests as described in [docs/architecture.md](docs/architecture.md#running-tests).
- Keep pull requests small and add a test for any new logic.
- Use invented content only (Acme, example.com) in code, tests and screenshots.
- Don't add GPL dependencies. In particular, `@blocknote/xl-*` packages are GPL.

By contributing you agree that your work is released under the [MIT license](LICENSE).

## Add a language

1. Copy `services/wiki-app/shared/i18n/en.ts`, translate the values (the keys are the Spanish source texts; keep `{0}`, `{1}`…).
2. Add it to `LANGS` and `DICT` in `services/wiki-app/shared/i18n.ts`. The typecheck tells you if a text is missing.
3. Do the same in `services/wiki-mcp/src/i18n.ts` and `src/i18n/`.
