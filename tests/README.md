# Tests

Set `BTDUBS_PI_PACKAGE` to the installed `@earendil-works/pi-coding-agent` package directory if Pi is not installed locally. This also enables the test against Pi’s actual session projection.

```sh
node --test tests/*.test.mjs
```

Run the fake-provider runtime smoke test with Pi:

```sh
pi --no-extensions --no-session --mode rpc -e ./tests/runtime-smoke.ts
```

The runtime check reports `btdubs runtime smoke passed`.

Run the automated Escape-order integration test on Linux with `pi`, util-linux `script`, and `stty` on `PATH`:

```sh
node --test tests/escape.integration.test.ts
```

This launches Pi in a pseudoterminal and checks both opening orders. It does not require Tool Guard or a live model. To check manually on other platforms:

```sh
pi --no-extensions --no-session -e ./tests/escape-smoke.ts
```

Run `/btw:escape-smoke` to open the permission prompt first. Repeat with `/btw:escape-smoke overlay-first` to open the overlay first. In both cases, the first Esc must close the overlay and leave the permission prompt open. The second Esc must dismiss the prompt and report `Escape order passed`.

None of these tests call a live model or write to your Pi session store.
