---
name: gemini-on
description: Turn the Gemini helper back on, so Claude may again delegate routine work to Gemini by the gemini-helper skill.
disable-model-invocation: true
---

Turn the Gemini helper on:

1. Delete the flag file `~/.claude/gemini-helper.off` if it exists
   (PowerShell: `Remove-Item "$env:USERPROFILE\.claude\gemini-helper.off" -ErrorAction SilentlyContinue`,
   bash: `rm -f ~/.claude/gemini-helper.off`).
2. Answer in one line, in the user's language: "Gemini is on: routine work goes to it again by the
   gemini-helper rules. Turn it off with /gemini-off."

Do not start any Gemini job just because it was turned on; delegate only when a task fits.
