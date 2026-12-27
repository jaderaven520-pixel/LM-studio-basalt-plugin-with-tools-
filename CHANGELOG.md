# Changelog

## 1.0.0

First public version.

- Streams replies and thinking from Basalt into LM Studio
- Passes LM Studio's tools to the model and its tool calls back to LM Studio
- Shortens long chats so they fit Basalt's context limit
- Waits and retries when Basalt reports that memory is low
