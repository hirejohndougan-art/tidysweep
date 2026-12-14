<p align="center">
  <img src="logo.png" alt="Tidy & Sweep" width="128" />
</p>

<h1 align="center">Tidy & Sweep</h1>

<p align="center">
  Free, open-source system cleaner and security toolkit for Windows, macOS, and Linux.<br/>
  No account, no subscription — every feature runs on your computer.
</p>

## About this fork

Tidy & Sweep is a fork of [Kudu](https://github.com/adventdevinc/kudu) (MIT). Kudu's desktop
tools are free, but several security features needed a paid Kudu Cloud subscription. This fork
removes the Cloud agent entirely and rebuilds those features to run locally:

| Feature | Kudu | Tidy & Sweep |
| --- | --- | --- |
| Vulnerability (CVE) scanner | Cloud Pro | Matches recognised installed programs to CPEs and queries the public [NIST NVD](https://nvd.nist.gov/) API directly. Optional free NVD key for faster scans. |
| Threat Monitor | Cloud Pro blocklist | Downloads free public feeds (abuse.ch Feodo Tracker & URLhaus, Spamhaus DROP) every 12 hours. Desktop notifications instead of server alerts. |
| Breach Monitor | Cloud Basic | Checks addresses against the free [XposedOrNot](https://xposedornot.com/) API, or Have I Been Pwned with your own key. Addresses are stored only on this computer. |
| Performance Diagnostics | Cloud Pro AI (OpenAI) | Built-in rules engine on this computer. Optional: a local Ollama model, or your own Anthropic / OpenAI-compatible key. |
| Remote management, Cloud history, startup/app safety ratings | Cloud | Removed. |

Configure all of this in **Settings → Security services**.

Not yet replaced:

- **YARA malware signatures** were downloaded from Kudu's server. The malware scanner still uses
  Microsoft Defender and built-in heuristics; set `YARA_RULES_SERVER_URL` in
  `src/main/ipc/malware-scanner.ipc.ts` to a server that serves the same bundle format to turn
  signatures back on.

## Features

Everything else from Kudu is unchanged: junk-file cleaner (500+ rules), registry cleaner,
startup manager, uninstaller with leftover cleanup, software and driver updater, disk analyzer,
duplicate and large-file finders, privacy shield, debloater, service manager, game mode,
scheduled cleans, history and recovery, and a full CLI (see [CLI.md](CLI.md)).

## Download

Installers are published on the [Releases page](https://github.com/hirejohndougan-art/tidysweep/releases). Installed copies update themselves
from there.

## Build

Requires Node.js 22+.

```bash
npm install
npm run dev            # run from source
npm run package:win    # Windows installer + portable
npm run package:mac    # macOS
npm run package:linux  # AppImage + deb
```

## License

MIT — see [LICENSE](LICENSE). Original work © Advent Development Inc (Kudu).
