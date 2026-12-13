# Building Stemista

You need:

- a Mac with Apple silicon and macOS 15 or later;
- Git, Xcode and its command line tools;
- CMake 3.22 or later;
- Node.js 26 with npm;
- [uv](https://github.com/astral-sh/uv).

The setup script fetches the pinned JUCE revision from its upstream repository.

```sh
npm --prefix ui ci
npm run ui:check          # type-check, lint and the UI tests
npm run engine:test       # the engine, with its fake provider and a fake bridge
npm run bridge:test       # the Live Remote Script, against a fake Live
npm run plugin:test       # the C++ tests
npm run installer         # dist/Stemista-<version>-macOS.pkg, universal, unsigned, with its checks
```

`npm run installer` never installs anything on your Mac. To install, open the `.pkg` it builds. With `STEMISTA_SIGN_APP`, `STEMISTA_SIGN_INSTALLER` and `STEMISTA_NOTARY_PROFILE` set to your Developer ID identities and a notarytool keychain profile, it also signs, notarizes and staples the package. [docs/installer.md](docs/installer.md) covers what goes where.

To work on the UI, run `npm run ui:dev` and open the local address in a browser. The mock engine in `ui/src/bridge/mock/` answers every command and every engine route. `npm run ui:shots` takes screenshots of each scene in headless Chromium, after `npm --prefix ui exec -- playwright install chromium`.

`shared/contract.ts` (UI and plug-in) and `shared/engine-api.ts` (UI, engine and bridge) are the contracts between the parts. The C++ in `plugin/src/bridge/Contract.{h,cpp}` and the Python in `engine/src/stemista_engine/models.py` mirror them by hand. A rule that two sides implement has shared cases in `shared/golden/`: change both sides in the same commit.

Never put third-party audio in the repository: tests synthesize their signals in code. When you report an audio or sync problem, or send a change, include your Live version, the sample rate, the buffer size and the tests you ran.
