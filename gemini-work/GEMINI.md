# Rules for every task in gemini-work

These are delegated jobs: another agent (Claude Code) wrote the task and will review the result.

- Chat memory is OFF here: never read or write `chat-memory.md` and do not ask "where did we stop".
  Everything you need is in the task prompt and the files it names.
- Work only inside the current task folder. Do not read or write other folders under gemini-work and
  do not look at earlier tasks or JOURNAL.md.
- Write the files directly. Do not explore, do not create scratch or helper files, do not use the
  network unless the task says so.
- Read only the files the task names. Do not open big files (videos, archives, logs over ~1 MB) unless
  the task asks for exactly that file: every file you read stays in this conversation's context.
- Work in stages. After each stage, update STATUS.md in the task folder: stages done, files written,
  what is left. If told to stop, finish only the current stage, update STATUS.md and stop.
- If a fix request comes into this conversation, change only what it lists.
- Reply in at most 3 lines: the files you wrote and the result. Never paste file contents into the reply.
