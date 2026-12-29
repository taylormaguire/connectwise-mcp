# Security Policy

## Security Architecture & Default Posture

`connectwise-mcp` is designed with **defense in depth** and a **strictly read-only default**:

- **Read-Only by Default (`GET`-only):** Standard startup (`connectwise-mcp`) registers **zero** write tools and enforces a strict `GET`-only HTTP client verified statically in CI via `npm run verify:readonly`.
- **Zero Destructive Routes:** No `DELETE` or `PUT` ConnectWise API codepaths exist anywhere in this repository, even when opt-in write mode (`--enable-writes`) is enabled.
- **Opt-In Controlled Writes & Autonomous-Loop Defenses:** Write tools are disabled by default and require explicit `--enable-writes`, granular scope allowlists (`--write-scopes`), mandatory `dryRun: true` previews (with `highImpactWarning` alerts on ticket closures and major billing reductions), single-use payload-bound HMAC-SHA256 confirmation tokens, strict profile & patch-field allowlist isolation on rollbacks, `_info.lastUpdated` optimistic concurrency checks, a sliding-window per-minute write ceiling (`--max-writes-per-minute`, default `12`), a cumulative per-session write ceiling (`--max-writes-per-session`, default `100`), opt-in human-review cooldown with anti-spin-loop token revocation (`--write-min-delay-ms`), opt-in client-email/external-note/description lock (`--internal-notes-only`), outbound AI-worm smuggling rejection, non-read-only MCP annotations + opt-in hard lock (`--lock-profile`) on `cw_switch_profile`.
- **Indirect Prompt Injection, ArtPrompt & ASCII Smuggling Defense:** ConnectWise ticket summaries, descriptions, customer notes, KB articles, SQL reports, and document previews can contain untrusted external text. All returned PSA text, exports, webhooks, and errors automatically strip invisible **Unicode Tag characters (`U+E0000–U+E007F`)**, **Variation Selectors Supplement (`U+E0100–U+E01EF`, emoji steganography)**, **BiDi Trojan-Source overrides (`U+202A–U+202E`, `U+2066–U+2069`)**, soft hyphens/invisible fillers, and **ANSI/OSC-8 terminal escape sequences**; redact credential fields & inline secrets; and run a non-destructive active detector (`prompt-guard.ts`) that flags visible instruction overrides, LLM role-delimiter spoofing, MCP write-tool coercion, and multi-line **ArtPrompt ASCII-art** banners with an explicit `_securityWarning` boundary directive. In default read-only mode, untrusted text cannot trigger any ConnectWise mutation. If you opt in to `--enable-writes`, **keep tool-call approval prompts enabled in your AI client** (and pair with `--internal-notes-only --write-min-delay-ms=3000 --lock-profile`) so a human always reviews every dry-run diff before confirming a `confirmToken`.
- **Local-Only Encrypted Vaults & Zero Telemetry:** Credentials are stored encrypted in **macOS Keychain**, **Windows DPAPI (`CurrentUser`)**, or **Linux Secret Service (`secret-tool`)** — or passed via environment variables — never written to client configs and never transmitted anywhere other than your configured ConnectWise PSA API hostname.
- **Opt-In Laptop-Compromise Data Controls:** Supports opt-in zero-disk ephemeral mode (`--ephemeral` / `CONNECTWISE_EPHEMERAL=true`), rolling SQLite retention pruning (`--retention-days <N>` / `CONNECTWISE_RETENTION_DAYS`), always-on `PRAGMA secure_delete = ON`, and one-command local data wiping (`connectwise-mcp purge`).

## Supported Versions

Security fixes are applied to the latest minor release on `main`:

| Version | Supported |
| --- | --- |
| `4.4.x` | Yes |
| `< 4.4.0` | No (please upgrade to the latest release) |

## Reporting a Vulnerability

**Please do NOT report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, please report them privately via **GitHub Private Vulnerability Reporting**:

1. Go to the [Security Advisories page](https://github.com/taylormaguire/connectwise-mcp/security/advisories/new).
2. Click **"Report a vulnerability"**.
3. Include:
   - A clear description of the vulnerability and potential impact.
   - Steps to reproduce or a minimal proof of concept (using synthetic/mocked data — **never include real ConnectWise API keys, Client IDs, Company IDs, or client data**).
   - The version of `connectwise-mcp` and Node.js you tested against.

### What to Expect

- This is a free, community-maintained open-source project maintained on a best-effort basis.
- Reports are reviewed as promptly as possible, and coordinated disclosure is appreciated before any public write-up.

## Responsible Use & No Warranty

This software is provided **free of charge, "AS IS", without warranty of any kind** (see [LICENSE](./LICENSE)). Users are solely responsible for:

- Configuring least-privilege ConnectWise PSA Security Roles (strongly recommended: a dedicated **Read-Only API Member** with `Inquire = All`, `Add/Edit/Delete = None`).
- Testing any optional `--enable-writes` workflow against a **ConnectWise Sandbox** before ever targeting production, and locking outbound write hosts via `CONNECTWISE_WRITE_ALLOWED_HOSTS`.
- Reviewing client-facing exports (`cw_generate_qbr_pack`) and internal exports (`cw_executive_board_pack`) prior to external distribution.
