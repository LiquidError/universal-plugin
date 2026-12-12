# Third-party licenses

## CodeMirror 5.65.21

Vendored as `Extension/Resources/codemirror.js`, `javascript.js`, `codemirror.css`, `sublime.js` (keymap), `closebrackets.js`, `matchbrackets.js`, `active-line.js`,
and the addons `search.js`, `searchcursor.js`, `dialog.js`,
`dialog.css`, `comment.js`. https://codemirror.net/5/

```
MIT License

Copyright (C) 2017 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## Windows VST3 Port & Universal Studio Dependencies

The following permissive third-party libraries are used by the Windows VST3 port and Universal Studio UI (fetched at build time into `Windows/third_party/`, Cargo, or `Windows/ui/node_modules/`):

### Steinberg VST3 SDK (v3.8.1)
- **License:** MIT License (`Copyright (c) 2026, Steinberg Media Technologies GmbH`)
- **Source:** https://github.com/steinbergmedia/vst3sdk
- *VST is a trademark of Steinberg Media Technologies GmbH, registered in Europe and other countries.*

### Google V8 & `rusty_v8` (`v8` crate)
- **V8 Engine License:** BSD-3-Clause (`Copyright 2014, the V8 project authors`) — https://v8.dev/
- **`rusty_v8` Bindings License:** MIT License (`Copyright 2019-2025 the Deno authors`) — https://github.com/denoland/rusty_v8

### Microsoft Edge WebView2 SDK (1.0.2903.40)
- **License:** BSD-3-Clause (`Copyright (C) Microsoft Corporation. All rights reserved.`)
- **Source:** https://www.nuget.org/packages/Microsoft.Web.WebView2/

### nlohmann/json (v3.11.3)
- **License:** MIT License (`Copyright (c) 2013-2023 Niels Lohmann`)
- **Source:** https://github.com/nlohmann/json

### dr_libs (`dr_wav`, `dr_flac`, `dr_mp3`)
- **License:** Public Domain / MIT-0 (`David Reid`)
- **Source:** https://github.com/mackron/dr_libs

### Universal Studio Web UI Packages
- **@ui-sdk/react & @ui-sdk/core:** Apache-2.0 (`Vercel Labs`) — https://ui-sdk.dev
- **React & ReactDOM:** MIT License (`Meta Platforms, Inc.`) — https://react.dev
- **lucide-react:** ISC License (`Lucide Contributors`) — https://lucide.dev

