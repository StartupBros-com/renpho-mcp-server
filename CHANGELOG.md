# Changelog

This changelog starts with 1.2.1, the first tagged source release. Earlier development used package version 1.2.0 without a GitHub release. The 1.2.1 entry describes changes since the pre-release source at [bede378](https://github.com/StartupBros-com/renpho-mcp-server/commit/bede378f50f4879f8c047637c4116204ca942716), not every feature already present in that source.

## 1.3.1 — 2026-12-22

### Fixed

- `get_measurements` shows the year in each date. A history that crosses New Year used to show only `Dec 31` and `Jan 1`. ([#42](https://github.com/StartupBros-com/renpho-mcp-server/pull/42))
- `get_weight_trend` skips readings with a zero, negative or non-finite weight, and no longer counts them. One zero weight at the start of the period used to produce a change of `Infinity%`. ([#48](https://github.com/StartupBros-com/renpho-mcp-server/pull/48))
- `get_measurements` says when it stopped at `limit`. It returns the newest readings first, so a period with more than 100 readings used to lose the older ones without a word.

### Changed

- `get_weight_trend`, `get_measurements` and `get_sync_diagnostics` have descriptions, so an assistant can tell what they do before calling them.
- `@modelcontextprotocol/sdk` moves from 1.32.2 to 1.32.3. ([#60](https://github.com/StartupBros-com/renpho-mcp-server/pull/60))

### Compatibility and verification limits

- This is a source release, as before: install dependencies and build locally. Configuration, tool names and arguments are unchanged.
- The automated tests use mocked Renpho responses. Live login and device compatibility were not checked for this release.

## 1.3.0 — 2026-12-17

### Added

- Optional friend mode reads a friend's daily measurements through a separate Renpho Health account, so the phone can stay signed in to the main account. Set `RENPHO_FRIEND_ID` to `auto` (exactly one friend) or to the friend's decimal user ID. Two tools appear in this mode: `list_friends`, and `get_friend_daily_measurements`, which returns one value per metric per day for 1 to 365 days across eight metrics. The other measurement, composition, trend, scale-user and sync-diagnostics tools point to the daily tool instead, because device discovery is skipped. The friends list is cached for five minutes, and `refresh_data` clears it. With `RENPHO_FRIEND_ID` unset or blank, the tool list and behaviour are unchanged. Contributed by [@DawidKrynski](https://github.com/DawidKrynski). ([#50](https://github.com/StartupBros-com/renpho-mcp-server/pull/50), closes [#20](https://github.com/StartupBros-com/renpho-mcp-server/issues/20))

### Security

- `@modelcontextprotocol/sdk` moves from 1.26.0 to 1.32.2 (range `^1.15.1` to `^1.32.2`). Renovate opened the 1.32.0 update as a security update; the advisories are listed in [#34](https://github.com/StartupBros-com/renpho-mcp-server/pull/34). ([#34](https://github.com/StartupBros-com/renpho-mcp-server/pull/34), [#28](https://github.com/StartupBros-com/renpho-mcp-server/pull/28))
- `zod` moves from 3.25.76 to 4.6.7, a major version. Renovate opened the 4.x update as a security update for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). ([#35](https://github.com/StartupBros-com/renpho-mcp-server/pull/35), [#36](https://github.com/StartupBros-com/renpho-mcp-server/pull/36))

### Changed

- `dotenv` moves from 17.2.3 to 18.0.10, a major version. Loading credentials from a `.env` file still writes nothing to stdout, so the MCP stdio stream stays clean. ([#29](https://github.com/StartupBros-com/renpho-mcp-server/pull/29), [#38](https://github.com/StartupBros-com/renpho-mcp-server/pull/38))
- The input schemas for `get_measurements`, `get_weight_trend` and `get_sync_diagnostics` no longer declare `"additionalProperties": false`, a side effect of the zod 4 and MCP SDK updates. The server already accepted and ignored unknown arguments in 1.2.1 and still does; wrong types are still rejected. The other schema differences are key order only.
- `winston`'s range rises to `^3.19.0`; the locked version was already 3.19.0. ([#26](https://github.com/StartupBros-com/renpho-mcp-server/pull/26))
- The license names StartupBros LLC (House of Vibe, houseofvibe.ai) as the copyright holder. ([#44](https://github.com/StartupBros-com/renpho-mcp-server/pull/44))
- The README ends with a House of Vibe footer. ([#33](https://github.com/StartupBros-com/renpho-mcp-server/pull/33))
- Package metadata, MCP initialization, and health-check output report version 1.3.0.

### Development and CI

- ESLint moves from 8 to 10 with a flat config, and the two `@typescript-eslint` packages are replaced by `typescript-eslint` 8. TypeScript, Prettier, tsx and `@types/node` are also updated. ([#39](https://github.com/StartupBros-com/renpho-mcp-server/pull/39), [#53](https://github.com/StartupBros-com/renpho-mcp-server/pull/53); routine development-dependency updates are not listed individually)
- GitHub Actions runs a frozen install, the test suite, lint and build on every pull request, on Node 24. ([#43](https://github.com/StartupBros-com/renpho-mcp-server/pull/43), [#53](https://github.com/StartupBros-com/renpho-mcp-server/pull/53))
- pnpm 11 installs without stopping for an interactive build-script approval; pnpm 10 skips the same build. ([#40](https://github.com/StartupBros-com/renpho-mcp-server/pull/40))

### Compatibility and verification limits

- This is a source release: install dependencies and build locally. It is not an npm publication and does not include a prebuilt executable.
- Node.js 18+ remains the declared runtime. pnpm 11 itself needs Node.js 22.13 or later, so on Node 18 or 20 install with pnpm 10. The locked install, 157 tests, lint, build, and a no-network MCP start-up check (version, tool list with friend mode off and on, clean stdout with a `.env` file) pass on Node 18.20.8 and 20.20.2 with pnpm 10.34.10, and on Node 22.23.5 and 24.22.3 with pnpm 11.28.12.
- Friend mode's automated tests use mocked Renpho responses. It has not been checked against Renpho's live API by the maintainers; open questions are on [#50](https://github.com/StartupBros-com/renpho-mcp-server/pull/50).
- The 1.2.1 limits on classic and advanced history scans still apply, and live login and device compatibility were again not independently verified for this release.

## 1.2.1 — 2026-10-26

### Fixed

- Login requests now include the `appVersion` and `platform` headers required by the request contract reported in [#19](https://github.com/StartupBros-com/renpho-mcp-server/issues/19). Encryption, the login payload, and numeric-only error reporting are unchanged. ([#21](https://github.com/StartupBros-com/renpho-mcp-server/pull/21))
- Measurement-history output renders every selected row instead of truncating at 20. The requested limit is still enforced by the service, up to 500 rows through the MCP tool. ([#14](https://github.com/StartupBros-com/renpho-mcp-server/pull/14))
- Classic-history pagination counts deduplicated current-user records toward the requested limit, continuing past other users' records and short newest pages. Unresolved scans fail explicitly instead of claiming empty or complete history. ([#17](https://github.com/StartupBros-com/renpho-mcp-server/pull/17))

### Maintenance

- Package metadata, MCP initialization, and health-check output report version 1.2.1.
- Diagnostics cache tests use a controlled clock. They verify cache reuse for an unchanged cutoff and a fresh scan when the cutoff advances, without depending on whether execution crosses a wall-clock second.
- Installation documentation distinguishes source releases from npm publication and corrects the Claude Code MCP configuration locations.

### Compatibility and verification limits

- This is a source release: install dependencies and build locally. It is not an npm publication and does not include a prebuilt executable.
- Node.js 18+ remains the declared runtime. No dependency versions or runtime requirements changed in this release preparation.
- Existing MorphoScan integration, multi-table discovery, and sync diagnostics are included; they were already present before these three fixes.
- Classic current-user scans retain at most 1,000 records per table and make at most six page requests. They still assume chronological pages and accurate cached device counts. An incomplete classic scan rejects combined history even when advanced measurements are available.
- Advanced scans retain their existing 1,000-record limit and explicit failure behavior for unsupported, malformed, or unsuccessful responses.
- Automated provider tests use synthetic encrypted responses and mocked fetch. Live login and device/account compatibility were not independently verified for this release. [#11](https://github.com/StartupBros-com/renpho-mcp-server/issues/11), [#18](https://github.com/StartupBros-com/renpho-mcp-server/issues/18), and [#19](https://github.com/StartupBros-com/renpho-mcp-server/issues/19) remain acceptance follow-ups.
