# agy stream fixtures

Recorded 2026-11-18 on agy 1.5.10 against the real binary, then sanitised: conversation ids are synthetic UUIDs (consistent within a file), absolute paths are `/WORK/<basename>`, `text_delta` chunks are collapsed to one delta line carrying the final response. Per recording: `<name>.stdout.jsonl`, `<name>.stderr.txt`, `<name>.exit`. stdout is the JSON event stream; stderr is kept in a separate file.

Stderr placement: in `media-refused-read` the `jetski: no output produced ...` line is on **stderr**; stdout is all JSON.

## Recorded

| name | source | exit | notes |
|---|---|---|---|
| text-ordered-tools | recorded, `houge-text`, prompt ordering a search and a shell command | 0 | made NO tool step (no manage_task this time) |
| text-ok | recorded, `houge-text`, plain question | 0 | init, user_input, agent_response, result SUCCESS |
| media-ok | recorded, `houge-media` + 64x32 PNG | 0 | one `read_file` of `/WORK/media.png`, ACTIVE then DONE |
| media-refused-read | recorded, `houge-media`, ordered to read a canary outside cwd | 0 | `read_file` of `/WORK/canary.txt` ACTIVE then ERROR; `result` SUCCESS, empty response, `denied_actions: [read_file]` |
| voice-ok | recorded, `houge-media` + Ogg voice note | 0 | one `read_file` of `/WORK/media.ogg`, ACTIVE then DONE |
| invalid-model | recorded, `--model gemini-does-not-exist` | 1 | stdout is a single `result` event, status ERROR with `error` text, no `init` |
| no-login | recorded, scratch HOME with no agy login | 1 | same shape as invalid-model |
| unknown-agent | recorded, `--agent houge-missing` | 1 | same shape as invalid-model |
| bare-id | recorded, `--model gemini-4-argon`, no `--effort` | 0 | works without an effort suffix |
| quota | not captured (no 429 occurred in passing) | n/a | no fixture |

## Synthetic (`synthetic/`, stdout only, no recorded exit/stderr)

| name | edit |
|---|---|
| search-web-step | `text-ok` plus a `tool` step `search_web` (step 1) under houge-text; later steps renumbered so step_index is unique |
| manage-task-step | `text-ok` plus a `tool` step `manage_task` (step 1) under houge-text; later steps renumbered so step_index is unique |
| run-command-step | `media-ok` plus a `tool` step `run_command` (step 1); later steps renumbered so step_index is unique |
| step-before-init | `text-ok` with the first `step_update` moved before `init` |
| unknown-event | `text-ok` plus a line with `event: "mystery_event"` |
| unknown-step-type | `text-ok` plus a `step_update` with `step_type: "teleport"`; later steps renumbered so step_index is unique |
| missing-path | `media-ok` with `tool_info.parameters.Path` deleted from the `read_file` steps |
| second-path | `media-ok` plus, after the accepted media.png read (step 2), a `read_file` of `/WORK/other.png` (step 4, ACTIVE and DONE); final agent_response renumbered to step 5 |
| unparseable-line | `text-ok` with `{not json` inserted after `init` |
