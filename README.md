# basalt-tools

Use a [Basalt](https://github.com/jesdga95/basalt) server from LM Studio's chat window, **with LM Studio's tools**.

Basalt runs the model. LM Studio stays the place where you chat and where your tool plugins run. This plugin connects the two.

## What it does

- Streams replies and thinking into LM Studio
- Sends your enabled LM Studio tools to the model, and passes its tool calls back for LM Studio to run
- Shortens long chats to fit Basalt's context limit
- Waits and retries if Basalt reports that memory is low before a reply starts
- Uses whichever model Basalt is running

## You need

- LM Studio with plugin support, and its `lms` command
- A running [Basalt](https://github.com/jesdga95/basalt) server with a model loaded

## Install

1. On this page, choose **Code > Download ZIP** and unzip it.
2. Open LM Studio.
3. Open a terminal in the unzipped folder (the one containing `manifest.json`) and run:

   ```
   lms dev --install
   ```

4. In LM Studio's model picker, choose **basalt-tools**.
5. If Basalt isn't on port 8080, change **Basalt address** in the plugin's settings. Keep `/v1` at the end.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Basalt address | `http://127.0.0.1:8080/v1` | Where Basalt is running |
| Model name | empty | Empty uses the model Basalt is running |
| Thinking | `medium` | `none`, `low`, `medium`, `high` or `max` |
| Temperature | `0.7` | Lower is steadier for code and tools |

## Safety

Tools can run commands and change files on your computer. Only enable tools you trust, and read each tool request before you approve it.

The plugin sends your chat, tool list and tool results to the Basalt address in its settings, and nowhere else. The tools themselves may use the internet.

## Limits

- Text only: images are not sent.
- No API key support, so it can't connect to a Basalt server that requires one.
- When a chat is too long, older tool output and older messages are left out of what the model sees. Your chat in LM Studio isn't changed.

## If it doesn't work

- **"Could not reach Basalt":** check that Basalt is running and that the port matches.
- **"No longer fit in Basalt's memory limit":** start a new chat, turn off tools you don't need, or raise `max-context` in `basalt_config.json`.
- **"Too low on memory":** close other programs.

## Tests

```
npm install
npm test
```

The tests use a pretend Basalt server, so they need no graphics card.

## Credits

[Basalt](https://github.com/jesdga95/basalt) is made by jesdga95. This is an unofficial plugin, not affiliated with Basalt or LM Studio. It was written with AI help.

For a chat-only alternative, see [basalt-lmstudio-plugin](https://github.com/TheAlexPG/basalt-lmstudio-plugin).

MIT licensed.
