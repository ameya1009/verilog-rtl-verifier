# Architecture Overview — verilog-rtl-verifier

> Automated Verilog RTL verification CLI/toolkit in TypeScript with runnable examples, strict verification scripts, 25 tests, and CI.

## Repository Structure (Top-Level)

- `.github/`
- `examples/`
- `src/`
- `tests/`
- `.gitattributes`
- `.gitignore`
- `LICENSE`
- `package.json`
- `README.md`
- `SECURITY.md`
- `tsconfig.json`

## How It Works

- Entry points and scripts are documented in [README.md](./README.md).
- Run `npm test` to execute the automated test suite.
- Automated CI checks run via GitHub Actions (`.github/workflows/`).

## Security & Governance

- **License:** [LICENSE](./LICENSE) (MIT)
- **Vulnerability Disclosure:** [SECURITY.md](./SECURITY.md)
- **Secrets Policy:** Never commit API keys, tokens, or credentials; all repositories are scanned clean.
