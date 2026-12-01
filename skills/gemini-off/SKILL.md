---
name: gemini-off
description: Turn the Gemini helper off. From now on every task is done by Claude only, regardless of limits, until the user runs /gemini-on.
disable-model-invocation: true
---

Turn the Gemini helper off:

1. Create the empty flag file `~/.claude/gemini-helper.off` (overwrite it if it exists), for example
   with the Write tool.
2. If a Gemini job started in this session is still running, cancel it with `agy_cancel` and finish
   that part of the work yourself.
3. Answer in one line, in the user's language: "Gemini is off: Claude does every task. Turn it back
   on with /gemini-on."

While the flag exists, never call `agy_run` (a PreToolUse hook also blocks it) and do not plan work
around Gemini, whatever the limits are.
