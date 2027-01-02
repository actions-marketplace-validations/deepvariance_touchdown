# The protocol between Touchdown and its browser extension

Version 1. Both sides test against the examples in `protocol/examples.json`. A change here changes both sides.

```
panel -- worker (extension) == native messaging == touchdown chrome-host == socket == touchdown in a terminal
```

The panel talks to the worker only. This file is about the line between the worker and the host. What the host and a terminal session say to each other is its own matter (`crates/core/src/browser/door.rs`).

## Lines and messages

- Name of the host: `com.deepvariance.touchdown`. One connection per Chrome profile, opened and held by the worker.
- Messages are JSON-RPC 2.0: a request has `id`, `method` and `params`, an answer has `id` and `result` or `error`, a notice has no `id`. Both sides send requests. Each side counts its own ids, from 1.
- Unknown fields are ignored. An unknown request is answered with `-32601`, an unknown notice is dropped. A field with a wrong type is an error, never a guess.
- **Parts.** Chrome closes the connection if the host sends 1 MB or more in one message. The host cuts the text of a longer message into pieces: `{"part": {"id": 7, "at": 0, "of": 3, "text": "..."}}`. They arrive in order, and pieces of two messages may be mixed. The worker joins the texts and reads the result as one message. At most 64 MB in all. The worker never sends parts.
- Texts are cut before they are sent: page text at what `max` says, a picture at 5 MB, an upload at 20 MB for all its files.

## Start

The worker sends `hello` first. Everything else waits for the answer.

`hello` {`protocol`: {`min`, `max`}, `extension`: version, `browser`: "Chrome", `profile`: {`id`: random, made once per profile, `name`}, `terminal`: whether terminal sessions may use this profile, `consent`: whether the user agreed on the first screen, `full`, `providers`: [name], the providers that the user agreed to in this profile}
answers {`protocol`: the version to use, `touchdown`: version, `signed_in`, `model`: a model or null, `reviewer`: a model or null, `mode`: "auto", `folders`: [folder]}

- No common version: error `version` with `data` {`min`, `max`}. The panel says which side to update.
- `signed_in` false: no model can be used. The panel says: run `touchdown` in a terminal and sign in. Keys never pass through here.
- A model: {`id`, `name`, `provider`: the provider's name as people know it, `local`: the model itself runs on this computer, `runs`?: see below, `ask`: its provider needs a yes first, `privacy`?: address of the provider's privacy page}.
- `local` is never said because of an address. Ollama on this computer passes some models on to its own servers, so the host asks it (`/api/tags`, `remote_host`). `runs` is "cloud" if the model runs on Ollama's servers, also if only its name says so (`:cloud`, `-cloud`), and "unknown" if the server is on this computer and does not say where the model runs, as every server other than Ollama. Without `runs` the model runs at its provider, or here if `local`. While Ollama has not answered, the host asks again and tells it with `host/changed`.
- `model` is null if several providers are set up and the user has not picked a model. The panel then lets the user pick one.
- A folder: {`id`, `name`, `path`: for showing only}.

`profile/set` {`terminal`?, `consent`?, `full`?, `name`?, `providers`?: the whole new list, also after a yes was taken back} (notice, worker to host) after the user changed one of these in the extension. The host only keeps them to know and to show. **There is no message in the other direction. Nothing can allow a site, turn on Full access or give consent except a click in the extension.**

### The yes to a provider

A model with `ask` gets nothing from a page until the user agreed to its provider in this profile. A missing `providers` is an empty list. Both sides hold to it:

- **Host.** While the conversation holds text or pictures of pages, no request goes to such a provider: not from the main model, the reviewer, a summary, a helper, or a model that steps in for another. This is checked before every request, so it also counts after the model was changed or a yes was taken back. `session/prompt` with such a model answers with the error `provider`, whose `data` has `provider`, before anything is sent. A reviewer without the yes is not asked, and the answer to `browser/review` is "ask".
- **Worker.** Refuses `browser/begin` and every `browser/act` with the error `provider` if the model named in `browser/begin` has `ask` and there is no yes. It does not send `browser/review` if the reviewer lacks it.
- A terminal hears of a change through the host at once.

## The conversation (worker to host)

Names and meaning follow `touchdown acp` where there is the same thing.

| Request | Params | Answer |
|---|---|---|
| `session/new` | `mode`, `model`? (id), `folder`? (id) | `session`, `mode`, `model`, `folder` or null |
| `session/list` | | `sessions`: [{`session`, `title`, `time` in seconds, `folder`}] |
| `session/load` | `session` | as `session/new`, after the conversation was sent again as updates |
| `session/close` | `session` | {} |
| `session/prompt` | `session`, `text`, `tabs`: [{`tab`, `title`, `origin`}] handed over, `pictures`?: [{`type`, `data`}] | `outcome`, when the work ended |
| `session/steer` | `session`, `text` | {}. Added while the agent works |
| `session/set` | `session`, `mode`? or `model`? | `mode`, `model` |
| `models/list` | | `models`: [model], `reviewers`: [model] |
| `reviewer/set` | `model` (id) | `reviewer` |
| `folder/choose` | `path`? | `folder`, or null if the user closed the dialog |

- Without `folder` the session has the browser only: no files, no commands, no tool servers. The folder of a session never changes; a new one makes a new session.
- `folder/choose` without `path` opens the system's dialog. Error `no_dialog`: ask for a typed path and send it as `path`.
- `host/waits` {`text`: words for the user, or null when it is over} (notice, host to worker). macOS itself may ask whether Chrome may open a folder on the Desktop, in Documents or in Downloads. Until the user answers, `folder/choose`, `session/new`, `session/load` or `session/list` does not come back. The panel shows the text, so that it does not seem to hang.

## Setting up a model (worker to host)

Only after a click of the user in the panel. No page, content script, terminal session or other extension can send these, and the model has no tool for them. **A key goes from the panel to the host and never back**, not in part and not in an error. The host keeps it where `touchdown login` does.

| Request | Params | Result |
|---|---|---|
| `providers/list` | | `providers`: [provider], those in use first |
| `provider/add` | `provider`, `key`?, `address`?, `name`? | `provider`, `models`. Tried first, without a paid call, and saved only if it worked |
| `provider/test` | `provider` | The same, with what is saved |
| `provider/remove` | `provider` | {} |
| `provider/sign_in` | `provider` | Like `provider/add`, when the user has finished on the provider's page |

A provider: {`id`, `name`, `how`: ["key" | "browser" | "address"], `state`: "ready" | "none", `from`?: "saved" | "environment" | "shared", `removable`, `address`?, `key_page`?: where one gets a key, `running`?: whether a server on this computer answers now, `models`?: how many, after add, test and sign-in}. "shared" is a TensorFactory key in `~/.config/tensorfactory` that other programs use too.

- "other" is a server that is not in the list. `name` (letters, digits, `-`) is made from the address if it is missing, and the answer has the real `id`. An address without a path gets `/v1`. `http://` only for this computer and the own network.
- `provider/open` {`provider`, `url`, `code`?} (notice, host to worker) while a sign-in waits: open this page. The user compares `code` with the one on the page. `provider/cancel` {`provider`} (notice, worker to host) ends it. A second sign-in ends the first.
- `host/changed` {`signed_in`, `model`, `reviewer`} (notice, host to worker): as in `hello`, whenever it changes, also after a sign-in in a terminal.
- The yes for a provider to get pages is separate from all this.

Errors, `data.code`: `key_refused`, `key_needed`, `offline`, `not_running` (nothing answers at an address on this computer), `no_models`, `bad_address`, `cancelled`, `failed`. The message is a fixed sentence of the host, never the provider's.

Errors of `session/prompt`, `data.code`: `offline`, `not_running` (a server on this computer), `key_refused`, `ollama_signin` (Ollama answered 401, which mostly means that the user is not signed in to its cloud; the message says what to do), `limit` (no credit, used up, or too many requests), `busy` (the provider has a problem of its own), `too_long` (the conversation no longer fits), `provider` (the yes to send pages is missing), `model` for the rest. `data.again`: whether going on makes sense. `data.wait`?: seconds that the provider asks to wait.

- `outcome`: `finished`, `passed` (the project's check passed), `builds`, `failing`, `stopped`.
- `session/cancel` {`session`} (notice). Sent by Stop, after the worker stopped by itself.

`session/update` {`session`, `update`} (notice, host to worker). `update.kind`:

| Kind | Fields |
|---|---|
| `user` | `text`: words of the user, when a conversation is loaded or in a terminal session |
| `text` | `text`: more of the answer |
| `text_end` | |
| `thinking` | |
| `step` | `step` (number), `title`, `name` (the tool) |
| `step_end` | `step`, `title`, `ok`, `summary` |
| `picture` | `step`, `type`, `data` |
| `retry` | `text`: the last piece of the answer is dropped and written again |
| `notice` | `text` |
| `status` | `used`, `size` (tokens), `cost`? in dollars |

`session/ask` {`session`, `title`, `detail`, `reason`, `can_always`} (request, host to worker) is a question about the computer, such as a command. Answer {`answer`: "yes" | "always" | "no", `words`?}. `session/unask` {`id`} (notice) takes the request with this id back.

## The browser (host to worker)

`browser/begin` {`session`, `task`, `terminal`: whether the session is in a terminal, `project`? (name), `mode`, `model`, `request`: the user's own words in this conversation, newest last, `read`?: [origin]} (request) comes before the first act of each task. Answer {}. The same task again only renews mode, model and `request`, for example after the user added something. A task is one `session/prompt` or one entry in the terminal. `browser/mode` {`session`, `mode`} (notice) when it changes.

`read` holds the sites whose text or pictures the conversation still holds, for example ["https://mail.example.com"]. It comes with every `browser/begin`, also a repeated one; missing or empty means that the host knows none. The entry "unknown" stands for page content whose site is not known any more, such as an old conversation or a picture that the user attached. It is foreign to every site, and questions call it "an earlier page". Both sides keep their own list for as long as the conversation lives, add what they hear from the other, and never take anything away because the other's list is shorter: the host adds the origins in `page` of an answer to `browser/act` and in `read` of `browser/review`. Only `browser/end` with `closed`: true empties it. At most 200 entries; above that the host leaves the rest out and adds "unknown".

`browser/quiet` {`session`, `task`} (request) comes after an answer of the model without tool calls, before `browser/end`, if this task has begun in the browser. Answer {`text`}, empty nearly always. The extension answers at once if the agent has changed nothing in the last two seconds. Otherwise it waits until then, and for the answer to a question that is still open; `browser/review`, `browser/asking` and `browser/asked` work meanwhile as during `browser/act`. `text` holds words of ours only, at most 1,000 characters, for example that a form was stopped. The model gets it and goes on, so that it cannot say "Done" as if the form had been sent, and its next last answer is followed by another `browser/quiet`. After three in one task the host ends it without asking again. Any error but a Stop of the user counts as an empty text.

`browser/end` {`session`, `task`, `closed`: the whole session ended} (notice).

`browser/act` {`session`, `task`, `step`} (request): one step at a time. The host sends the next one after the answer. Answer:

{`text`: words of ours about what happened, `page`?: [{`origin`, `text`}] text from the page, by the frame it comes from, `tab`, `origin`, `title`, `url`: without what follows `?` or `#`, `next`?: there is more, and a `read` with this number as `from` goes on, `picture`?: {`type`, `data`}, `wrote`?: characters typed into the page, `label`?: name of the element, at most 60 characters, for the user to read, `file`?: name of a download}

`text` holds nothing that the page wrote. Everything from the page is in `page`, `title` and `url`.

| `step.kind` | Fields | What it does |
|---|---|---|
| `open` | `url`, `tab`? | Opens an address, in a new tab without `tab` |
| `tabs` | | Lists the tabs of this session in `page`, one entry per tab |
| `use` | `tab` | Goes on in this tab |
| `close` | `tab` | Closes a tab that the agent opened |
| `read` | `max`, `from`?, `ref`? | The visible part first, at most `max` characters. `from` goes on after a cut |
| `find` | `text` | Elements and text that contain it |
| `click` | `ref`, `double`? | |
| `type` | `ref`, `text`, `clear`?, `enter`? | |
| `key` | `keys`: such as "Enter", "Control+a" | No copy, cut or paste |
| `scroll` | `ref`? or `by`: "up", "down", "top", "bottom" | |
| `hover` | `ref` | |
| `choose` | `ref`, `values`: [text] | |
| `fill` | `fields`: [{`ref`, `value`}] | Several fields. Sends nothing |
| `picture` | `ref`?, `whole`? | JPEG, closed fields covered |
| `console` | | Messages since the tab was used |
| `network` | | Method, address without query, status, type, time. No headers, no contents |
| `upload` | `ref`, `files`: [{`name`, `type`, `data`: base64}] | The host checked and read the files. A path is never accepted |
| `download` | `ref` | Into `Downloads/Touchdown` |
| `wait` | `for`: "quiet" or a text, `ms`? | At most 30,000 |

`tab` and `ref` are names such as `t2` and `e41`, valid for one session. A `ref` belongs to one document and is worth nothing after the page changed.

An error of `browser/act` has a number and `data.code`:

| `data.code` | Meaning for the agent |
|---|---|
| `stopped` | The user pressed Stop. No further act in this task |
| `no_consent` | The first screen was not accepted yet |
| `provider` | The user has not agreed to send pages to the provider of this model |
| `denied` | The user said no. `data.words` may say more. Do not ask again |
| `refused` | Never allowed, such as `file://` or a closed field |
| `mode` | Not in Plan mode |
| `stale` | The element changed or is gone. Read again |
| `covered` | Something lies over the element |
| `not_found`, `timeout`, `failed` | As they say |
| `gone` | The tab was closed or taken back |
| `other_task` | Not the task that `browser/begin` named |

`browser/alive` {} (notice) every 2 seconds while a task runs. Without it for 5 seconds the worker stops all tasks by itself. The answer to a question of the user may take as long as it takes; the host goes on sending it.

`browser/stop` {`session`} (notice): Esc in the terminal, for example. After any stop the worker refuses acts of that session until a new `browser/begin`. After **its own** Stop button it also refuses `browser/begin` of that session until the user goes on in the extension: a new prompt in the panel, or "Let it go on" for a terminal session.

## Who decides (worker to host)

The worker knows the page, so it recognises what a step would do. It decides by itself about sites, payments, lasting access, closed fields and special addresses, and shows those questions itself. For the rest:

`browser/review` {`session`, `task`, `act` (id of the waiting `browser/act`), `kind`, `origin`, `label`: name of the element, `about`: a few words about the act, from code, `text`?: what would be sent, `to`?: [recipient], `near`?: the text around the element, up to 600 characters, `read`: [origins read in this conversation, or "unknown"]} (request), while the `browser/act` waits. Answer {`answer`: "allow" | "ask" | "no" | "payment" | "access" | "account", `reason`}.

"payment", "access" and "account" (deletes or closes an account): the reviewer saw something that only the user may decide, also in a language that the worker's lists do not know. The worker then always shows the card of that kind, in the browser only. An answer that the worker does not know counts as "ask".

`kind`: `message`, `post`, `delete`, `settings`, `upload`, `download`, `carry` (writing on a site after another one was read), `address` (an address the model made up), `submit` (submits something or presses a shortcut of the page, and no rule of the worker recognises it), `form` (a form that the page sends by itself after a step; `text` is "sent to: /save?role=admin; name: value; name: value", with the host if the form goes to another website, and with the fields in their order, hidden ones too, a file by its name, "closed field" instead of a password or code, "hidden code, N characters" instead of a token, or "unknown fields", at most 1,500 characters; `label` is the element pressed before; a message in the user's own words comes as this kind too if its form holds other things that the user did not name; for a button of a form, `submit`, `delete` and `settings` carry the same `text` already before the press), `step` (any change, in Ask mode).

| | Ask | Auto | Auto with Full access |
|---|---|---|---|
| `step` | the worker asks the user | not sent | not sent |
| `message`, `post` | the worker asks | the worker compares, see below | goes |
| `submit`, `form` | the worker asks | `browser/review` | `browser/review`, but only "payment", "access" and "account" count |
| other kinds | the worker asks | `browser/review` | goes |
| payment, lasting access, deleting an account, local address | the worker asks, in every column | | |

- In Auto a **message or post** goes without a question only if its whole text and every recipient stand in the user's own words from `browser/begin`. Anything else, also a recipient that could not be read: the card with recipient and full text. The reviewer has no say.
- "ask" and every error or silence of 30 seconds: the worker shows the card. "no" is only for rules in code; the step ends with `denied`.
- An `address`: the host marks an `open` that the model made up with `step.made_up`: true.

`browser/asking` {`session`, `ask` (number), `kind`, `origin`, `title`, `detail`, `where`: "browser" | "either"} (notice, worker to host): the user is being asked. A terminal session shows it. With "either" the user may answer there, and the host sends `browser/answer` {`session`, `ask`, `answer`: "yes" | "no", `words`?} (notice). The first answer counts. **The worker drops an answer to a question with "browser"**: sites, payments, lasting access, deleting an account, local addresses and what the user must do. `browser/asked` {`session`, `ask`, `answer`} (notice, worker to host) closes the question.

`kind` in `browser/asking` is one of the above, or `site`, `local`, `payment`, `access`, `account`, `hand_over`. `hand_over`: the user has to do something, such as sign in, type a code or pass a bot check, and then presses "I'm done". The act waits and then answers with `text` "The user did this step."

## The extension's own storage

`chrome.storage.local`, trusted contexts only: profile id and name, consent, sites, Full access, terminal, show each step, open tabs. Never `chrome.storage.sync`. The host never reads or writes it.

## The id

The manifest's `key` is the public key of the store, so an unpacked copy has the same id as the one in the store: `olcmeoanlibmjnilpdomjecancdohnkj`. The host accepts this id only.

```
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmCg16LjBDyUzaZHtXC6VSjM/7/fV5y9Mg3uHn7reAqIBYdY+GW5Mm/7Cl5Yi4Lj4dHJ0eVkcaSTn60dDBbHi7CcENGDCloxOQ2tAycRH1UQ7FJmxGEMGUFF9JyDlrTKSGS78w+yi1axKFkVKAqs83UnGbmWdMksEiGgXYJt8yehm4xKkFxqUlvcoCmmvkFKImeDMU6xuvbSa9GGrQ3FBz1nfFJEbvpirq8GEVE3xkZfqz/QsQbmKdW17B4SD85MotOpWRLelpyHowaJodfYT5rCPR1wNr3TZqUs4AvryNonC47x4FcGBElEhEQNB5mlCNwMT6cUAiyFQSkRGkF7WewIDAQAB
```
