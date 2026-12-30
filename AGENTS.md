# ImageFlow repository guidelines

- Use English for Git commit subjects, bodies and release notes. Prefer Conventional Commits, for example `feat: add a traffic filter`. This repository-specific rule takes precedence over workspace defaults.
- Keep the English and Simplified Chinese interfaces in sync. Follow Magpie's language and use English for unsupported languages. Keep localized screenshots in their matching README.
- Never commit real traffic data, local settings or image payloads. Use synthetic fixtures for tests and screenshots.
- Run `npm test`, `bun test tests` and `python scripts/package.py` before publishing. Bump the stable package version only for an intended release.
