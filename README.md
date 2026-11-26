# pi-btdubs

Ask a side question in Pi without interrupting the main agent. Requires Pi 1.6.1 and Node.js 24 or newer. Tested on Windows.

Install from a Git ref:

```sh
pi install git:github.com/petereichinger/pi-btdubs@v0.1.2
```

Or try the local package without installing it:

```sh
pi -e .
```

| Command | Action |
| --- | --- |
| `/btw <question>` | Ask in a new side thread. Each new question gets its own entry in `/btw:threads`. |
| `/btw:show` | Reopen a hidden answer or show the latest exchange on the current branch. |
| `/btw:threads` | Select a saved thread for the current main session. |
| `/btw:clear` | Confirm deletion of all side threads for the current main session. |

While the answer streams, **Enter** or **Space** hides it and **Esc** cancels it. When it finishes, **R** asks the same question again, in the same side thread using the current main-session state. Use Up/Down to scroll. A tool result is available only after Pi finishes the tool call. Use a normal saved main session if you want to resume its side threads after restart.

If the `/btw` overlay and a permission prompt are both open, the first **Esc** closes `/btw`, regardless of which opened first. Press **Esc** again to dismiss the permission prompt.

## Model

By default, the side request uses the main model. Set a global default in `btdubs/config.json` under Pi's agent directory:

```json
{ "model": "openai/gpt-5.4" }
```

Override it for one question with `/btw --model <provider/model-id> <question>`. The model must be configured in Pi and accept tool calls.

## Storage

Successful side exchanges are saved as Pi JSONL under `btdubs/sessions/` in Pi's agent directory. `btdubs/index.sqlite3` tracks the threads and selection for each main session. A separate `btdubs/writer.sqlite3` serializes saves and deletion across Pi processes. Side exchanges do not get added to the main transcript. The side model can read excerpts from the main session on demand; those tool results are not saved to the side transcript.

To check persistence in Pi, ask a side question, exit, resume the same main session (`pi --resume -e .` when loading the project locally), and run `/btw:show`.
