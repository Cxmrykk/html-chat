# HTML Chat

A minimal, single-file browser chat client for OpenAI-compatible APIs. Zero frameworks, no backend, everything lives in one `index.html` and stores your chats locally in IndexedDB.

## Quick Start

### Use it directly

Open `index.html` in any modern browser, or use the upstream URL:

- [cxmrykk.github.io/html-chat](https://cxmrykk.github.io/html-chat/)

### Connect an API

1. In the sidebar under **Settings**, enter your **Base URL** (e.g. `https://api.openai.com/v1`, OpenRouter, LiteLLM, or a local Ollama/vLLM/LM Studio endpoint) and your **API Key**.
2. Pick a model from the dropdown above the prompt box and send a message.

### Image and Video Generation

- The OpenAI spec has no way of telling model capabilities apart, so you might need to select them manually in the settings. Models are fetched automatically from the `GET /v1/models` endpoint.

### Build from source

Requires Node.js.

```bash
npm install
npm run dev     # start dev server
npm run build   # bundle everything into the root index.html
```

## The Concept

I built this to improve my own LLM workflow since I found that I was juggling too many clients (Claude, AI Studio, llama.cpp, etc). This one combines the features that I like from those and adds some of my own stuff. There have been multiple iterations and revisions, but here are the main values:

- **Data privacy first:** Everything needed is bundled in the HTML file served to you. Stored data stays local in the browser.
- **Powerful chat management:** Has all of the essentials like chat forking, deleting, renaming, editing, etc.
- **Basic UI:** Gets out of the way, snappy animations and low latency. Optimised to be a tool rather than a platform.
- **Portable:** Can run it on anything that has a browser, with accessibility and compatibility in mind.

## Shortcuts

| Shortcut              | Action                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `Ctrl/Cmd + Enter`    | Send message / Save edit                                                                    |
| `Shift + Click` Send  | Add message without calling the API                                                         |
| `Alt + Click`         | Edit the clicked part of a message                                                          |
| `Up` / `Down`         | Previous / next part of the chat (paragraph, list, code block...), when not typing          |
| `Shift + Up` / `Down` | Previous / next message, when not typing                                                    |
| `Alt + T`             | New chat                                                                                    |
| `Alt + R` / `Alt + W` | Rename / Delete current chat                                                                |
| `Alt + Up` / `Down`   | Switch between chats                                                                        |
| `Alt + P` / `C` / `D` | Toggle sidebar / chat / theme                                                               |
| `Alt + I`             | Toggle advanced settings                                                                    |
| `Ctrl/Cmd + Click`    | Copy code block, math formula, or chat transcript; edit thinking levels (on model selector) |

## License

See [LICENSE](LICENSE).

