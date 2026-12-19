# Code Signing Policy — Ricardinho Speak

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## 1. Team Roles & Responsibilities
- **Authors / Committers:** `@rvandre13`
- **Reviewers:** `@rvandre13` (all external Pull Requests are reviewed before merge)
- **Approvers:** `@rvandre13` (multi-factor authentication enabled on both GitHub and SignPath)

## 2. Scope of Signed Artifacts
Only official Windows release artifacts built transparently from this public repository via **GitHub Actions** (`.github/workflows/build-desktop.yml`) are submitted for signing:
- `Ricardinho-Speak-Installer.exe` (Windows NSIS installer)
- `Ricardinho-Speak-Installer.msi` (Windows MSI installer)
- `open-speak-desktop.exe` (Ricardinho Speak Desktop application binary)

Local developer builds and unrelated third-party binaries are never signed.

## 3. Privacy Policy
- **Voice & Screen Sharing:** Peer-to-peer encrypted via WebRTC (DTLS-SRTP). Audio and video streams are not recorded or stored on the server.
- **Telemetry:** Optional CPU, RAM, and voice ping indicators are computed locally on the user's machine and are never transmitted to third parties or external analytics services.
- **Accounts & Servers:** Only the minimum data required to operate user accounts, server membership, roles, and channels is stored in the server database.
- **Temporary Chat Media:** Images/videos shared in chat are automatically deleted after 24 hours.

## 4. Incident Response
If a security vulnerability or unauthorized signing activity is suspected, the maintainer will immediately pause releases, investigate the incident, notify SignPath Foundation, and request revocation of affected certificates or permissions.
