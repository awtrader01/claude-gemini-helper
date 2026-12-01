# Project context: my-game (keep this under ~40 lines)

- Engine: Godot 4.3, GDScript, 4-space indents, snake_case files.
- Levels are JSON in data/levels/, one file per level, schema in data/levels/_schema.json.
- UI strings live in data/strings.csv (key,en,ru); never hard-code text in scenes.
- Textures: 512x512 PNG, no alpha unless the name ends in _a.
