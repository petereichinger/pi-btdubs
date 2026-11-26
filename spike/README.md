# Pi 1.6.1 integration spike

Run from the repository root in an interactive terminal:

```sh
pi --no-extensions --no-builtin-tools --no-session -e ./spike/index.ts
```

This loads the spike without installing it. It makes real model requests using the selected Pi model. It does not save side threads. The initial request contains no main-session messages; the side model can fetch text on demand with `query_session`.

1. Run `/btw-spike List 20 short facts about Saturn`. Confirm that the Markdown answer streams in a full-width panel at the bottom, with a border and a distinct background. Press **Enter** or **Space** to hide it, run `/btw-spike:show` to reopen it, and press **Esc** while it is still running to cancel only the side request. Check that Up/Down scroll a long answer.
2. Ask the main model for a long answer and start another `/btw-spike` while it streams. Confirm both requests continue. Cancel the side answer and verify the main answer still completes.
3. Tell the main model: `Call btdubs_spike_gate now, then tell me the result.` The test tool waits ten seconds and then opens a confirmation dialog. During the wait, start `/btw-spike List 20 short facts about Jupiter`. When the main dialog appears, verify that it can receive input. If the side overlay still has focus, hide it first. Accept the dialog, check that the main turn completes, and reopen the side answer. The overlay displays the source leaf and projected tool-result count at submission; a question asked after the tool completes should see the new result.
4. During another test tool run, ask `/btw-spike Use query_session to tell me what btdubs_spike_gate returned on its latest invocation.` A side question submitted while the tool is running cannot see its later result. Once both runs finish, reopen the side answer and press **R**. The leaf and projected tool-result count should update, and the same question can now retrieve the completed result.
5. Check that neither side question nor side answer appears in the main conversation. If a provider request fails, check that the error is visible in the overlay or reported when it is hidden.

## Non-interactive checks

Run `node --test spike/query-session.test.mjs` for lookup and fake-provider tests. Set `BTDUBS_PI_PACKAGE` to the installed Pi package directory to include the test against Pi's actual branch, compaction, and context-edit projection.

`get_commands` in Pi RPC mode should list `btw-spike` and `btw-spike:show`. The native storage smoke test takes the directory of the installed `@earendil-works/pi-coding-agent` 1.6.1 package:

```sh
node spike/storage-smoke.mjs /path/to/pi-coding-agent
```

The smoke test checks native JSONL replacement, session ID and metadata round-trip, and `node:sqlite` availability. It does not test process crashes or concurrent access.
