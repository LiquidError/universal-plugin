# Contributing

Bug reports and ideas are welcome as [issues](https://github.com/LiquidError/universal-plugin/issues/new/choose).

**Ask before you build.** Open an issue, say what you want to change, and wait for a yes before you write code. One person maintains this, so a pull request without an agreed issue may be closed unread. Fixing a typo or a broken link needs no issue.

## Pull requests

1. Fork the repository and branch from `main`.
2. Build and test with [Windows/README.md](Windows/README.md). `Windows\test.ps1` must pass.
3. Keep it to the one change you agreed on, and add a test that fails without it.
4. If you change how something works, change the page in `docs/` that describes it.
5. Link the issue, and say what you checked in your DAW.

Every pull request is reviewed, and only the maintainer merges.

## Where a change belongs

- **Windows, Universal Studio and the canvas:** here.
- **The macOS Audio Unit:** the [original project](https://github.com/inkandswitch/universal-plugin).

What you contribute is licensed under the [MIT License](LICENSE).
