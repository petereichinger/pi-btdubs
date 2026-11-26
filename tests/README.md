# Tests

Set `BTDUBS_PI_PACKAGE` to the installed `@earendil-works/pi-coding-agent` package directory if Pi is not installed locally. This also enables the test against Pi’s actual session projection.

```sh
node --test tests/*.test.mjs
```

Run the fake-provider runtime smoke test with Pi:

```sh
pi --no-extensions --no-session --mode rpc -e ./tests/runtime-smoke.ts
```

The runtime check reports `btdubs runtime smoke passed`. None of these tests call a live model or write to your Pi session store.
