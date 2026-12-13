# Building Universal Plug-In for Windows

How to build, test and release the VST3, and how to connect the MCP server. To install and use the plug-in, see the [main README](../README.md). For the canvas, see [docs/canvas.md](../docs/canvas.md).

## Build and test

You need Git, Visual Studio 2022 with *Desktop development with C++*, CMake, Rust (`cargo`), Python 3 and Node.js 20 or later.

```powershell
# Build the engine, the Studio UI and UniversalPlugin.vst3, then run Steinberg's validator.
# Downloads the SDKs it needs the first time.
.\Windows\build.ps1

# Run all tests
.\Windows\test.ps1

# Install to C:\Program Files\Common Files\VST3\ (as Administrator, with the DAW closed)
.\Windows\install.ps1
```

GitHub does the same build and runs the same tests on every pull request (`windows-test.yml`). For someone's first pull request, the maintainer has to approve the run.

To work on the Studio UI in a browser, without a DAW or sound:

```powershell
npm --prefix Windows/ui ci
npm --prefix Windows/ui run dev
```

## What is where

| Path | What it is |
|---|---|
| `jsengine-v8/` | The JavaScript engine: V8 behind the same C interface as the macOS engine (`Extension/Sources/JSEngine.h`), with a watchdog that stops endless loops and patches that fill the memory |
| `src/` | The VST3 plug-in, its WebView2 window, files and samples, the agent and the local control server |
| `ui/` | Universal Studio (React). The canvas is in `ui/src/canvas/` and `ui/src/components/canvas/` |
| `mcp/` | The MCP server |
| `tests/` | Canvas, preset, native and MCP tests |

The runtime, the default library and the Classic editor are shared with macOS and live in `Extension/Resources/`.

## MCP server

Add this to your MCP client's configuration:

```json
{
  "mcpServers": {
    "universal-plugin": {
      "command": "python",
      "args": ["<path-to-repo>/Windows/mcp/server.py"]
    }
  }
}
```

It finds every running instance of the plug-in. A client can read and edit patches and libraries, set parameters, play notes, and build on the canvas (`canvas_act`). The canvas needs the plug-in's window open in Studio.

The server talks to the plug-in on this computer only, at `127.0.0.1` on the first free port from 47290 to 47310. Each session has its own access token, stored in `%LOCALAPPDATA%\UniversalPlugin\server-<pid>.json` (the next server to start deletes those of processes that have ended, which a crashed DAW leaves behind), and requests from web pages are rejected.

## API keys

The agent's Anthropic and Gemini keys are encrypted with Windows DPAPI for the current user and stored in `%LOCALAPPDATA%\UniversalPlugin\`.

## Releases

```powershell
.\Windows\package.ps1 -Version v0.1.0-win
```

This writes the release zip and its SHA-256 to `dist\`. The GitHub workflow `windows-release.yml` does the same on a clean machine and publishes the release, when you run it by hand or push a `v*-win*` tag.

The workflow signs the plug-in and installer with Azure Artifact Signing if these repository secrets exist, and otherwise publishes them unsigned: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`.
