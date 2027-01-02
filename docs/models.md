# Models and providers

You choose who runs the model: OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Groq, Mistral, xAI, your ChatGPT plan, Ollama or LM Studio on your own computer, any server that speaks the OpenAI format, or TensorFactory.

**TensorFactory is our own service.** It is one choice of several, and Touchdown works without it. Two things need its key: `auto`, `fast`, `balanced` and `best`, which pick a model for you, and [media](#media). With any other provider you choose the model yourself.

**What is tested:** only TensorFactory is tested with the real service so far. All others, the ChatGPT sign-in too, are tested against copies of their formats. If one does not work for you, please [tell us](https://github.com/deepvariance/touchdown/issues).

`touchdown models` lists every model with its price. In the app, `/model` switches at any time and keeps the conversation. While the agent works, the new model takes over with your next message.

| Choice | Use it for |
|---|---|
| `auto` | the default: `balanced`, then `best` when a problem resists |
| `fast` | small jobs at the lowest price; slower than `balanced` |
| `balanced` | everyday work |
| `best` | hard problems |

Any model id works too: `touchdown -m z-ai/glm-5.3`. Part of the name is enough if only one model matches.

## Adding a provider

`touchdown login` shows the list: choose one, paste its key, done. The key is checked before it is saved. Inside the app, `/login` does the same without ending your conversation. To skip the list:

```sh
touchdown login openai
touchdown login anthropic
touchdown login ollama
touchdown login tensorfactory
touchdown login work --url https://models.example.com/v1
touchdown -m openai:<model>
```

For scripts, pipe the key in (`echo "$KEY" | touchdown login openai`) or read it from a file (`--from .env`). `touchdown login --browser` signs in to TensorFactory without a key. `touchdown logout openai` removes a key.

Use `--format anthropic` for servers that speak Anthropic's format. Keys come from variables such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and `OPENROUTER_API_KEY`, or are stored in `~/.config/touchdown/keys.toml`, readable only by you. Claude subscriptions cannot be used here; use an API key.

With a key in such a variable you still choose a model once: `touchdown login openai` shows the list and remembers your choice, and `touchdown run -m openai:<model> "task"` names one for a single run.

If your own server wants a key, `touchdown login` asks for it. If it has no list of models, add it with `--url`, as above, and name the model yourself.

Prices of other providers are unknown to Touchdown, so the spending limit cannot cover them unless you give them: `touchdown login openai --input-price 1.25 --output-price 10` (dollars per million tokens).

## Your ChatGPT plan

```sh
touchdown login chatgpt
touchdown -m chatgpt:<model>
```

This opens OpenAI's own sign-in page in your browser. Usage counts against your plan, so Touchdown shows "ChatGPT plan" instead of a price, and the spending limit does not apply. The sign-in is stored in `~/.config/touchdown/chatgpt.json`, readable only by you. `touchdown logout chatgpt` ends it.

## Models on your own computer

Start [Ollama](https://ollama.com) or the server of LM Studio, then choose it in the list. You need no key. Ollama's cloud models, whose names usually end in `cloud`, run on Ollama's servers and not on your computer.

Ollama gives a model little room by default: 4,000 tokens on computers with less than 24 GB of graphics memory. That is too little for coding, so the model soon forgets what it read. Ollama advises at least 64,000 for coding tools. Set it in the settings of its app, or start it like this:

```sh
OLLAMA_CONTEXT_LENGTH=64000 ollama serve
```

More room needs more memory. `ollama ps` shows how much a model got. Touchdown asks Ollama (0.10 or newer) for that number and shortens long conversations in time, because Ollama itself drops the oldest part without telling anyone. Choose [a model that can use tools](https://ollama.com/search?c=tools); others cannot edit files.

## Media

This needs a TensorFactory key.

```sh
touchdown image "a paper boat on a wet street" --size 16:9 -o boat.png
touchdown image "make the sky pink" --input boat.png
touchdown video "the boat drifts away" --input boat.png
touchdown speak "Your order has shipped" -o shipped.wav
touchdown music "lo-fi, soft piano" --seconds 60
touchdown transcribe call.mp3
```

With `-o`, choose an existing folder. If the folder is missing, Touchdown stops before asking the service to make anything.

The agent can do the same while it works. Anything above $0.05 asks first. To use this with Blender, HyperFrames or your own videos, see [ready-made connections](extending.md#blender-hyperframes-and-video-editing).
