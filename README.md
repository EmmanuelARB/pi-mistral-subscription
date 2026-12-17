# pi-mistral-subscription

[![gate](https://github.com/EmmanuelARB/pi-mistral-subscription/actions/workflows/gate.yml/badge.svg?branch=main)](https://github.com/EmmanuelARB/pi-mistral-subscription/actions/workflows/gate.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A [Pi](https://github.com/earendil-works/pi) package that lets you use your Mistral subscription with Pi's built-in `mistral` provider.
It adds browser sign-in through Mistral AI Studio to `/login`. Pi supplies streaming and prompt caching; while you are signed in, the extension completes Pi's model catalog with what the Mistral API serves, hides a few entries Mistral refuses on a subscription, and adds one field to each request: the client metadata Mistral needs to bill your plan instead of your API budget.
It runs no proxy server and contains no credentials, tokens or API keys.

Install from `main` or a pinned [release tag](https://github.com/EmmanuelARB/pi-mistral-subscription/releases). Changes land through reviewed pull requests with a passing gate.

## Install

Use Pi 0.99.0 or newer and Node.js 22.19.0 or newer. See [Compatibility](#compatibility) for the tested versions.

Install directly from this public GitHub repo:

```sh
pi install https://github.com/EmmanuelARB/pi-mistral-subscription
```

This follows `main`, and `pi update --extensions` moves it to the latest merged change.
To stay on a released version instead, pin a tag from the [releases page](https://github.com/EmmanuelARB/pi-mistral-subscription/releases):

```sh
pi install git:github.com/EmmanuelARB/pi-mistral-subscription@v0.3.0
```

`pi update` leaves a pinned install on its tag; run `pi install` again with a newer tag to upgrade.
Each release's notes list what changed.

Or try it for one Pi run without adding it to settings. Run `/logout` before you end such a trial: without this package Pi cannot use the stored sign-in, and it then leaves `mistral` unavailable, even with `MISTRAL_API_KEY` set.

```sh
pi -e https://github.com/EmmanuelARB/pi-mistral-subscription --model mistral/mistral-medium-3.5
```

For local development from a checkout:

```sh
git clone https://github.com/EmmanuelARB/pi-mistral-subscription
pi install ./pi-mistral-subscription
```

## Sign in

Start Pi and sign in:

```text
/login
```

Choose **Sign in with an account**, then **Mistral**, and complete the browser sign-in with your Mistral Pro or higher account. Pi waits for the sign-in by itself, so you can open the link on any device.

If you cancel browser sign-in, Pi stops waiting even when a request is still pending. A late response does not complete the cancelled sign-in. This behavior ships in [v0.2.1](https://github.com/EmmanuelARB/pi-mistral-subscription/releases/tag/v0.2.1).

After you sign in, select a model with `/model`. You can also select a model when you start Pi:

```sh
pi --model mistral/zai-glm-5-3 --thinking max
```

Change the reasoning level with Shift+Tab or `--thinking`. The footer shows `(sub)` while the sign-in is active.

### What the sign-in changes

The sign-in returns a Mistral API key, which Pi stores in `auth.json`. Pi keeps one stored credential per provider, which has a few consequences:

- **It replaces a stored `mistral` API key.** Keep a copy if you still need that key.
- **`MISTRAL_API_KEY` is ignored while you are signed in.** After `/logout`, Pi uses the variable again without telling you, and that usage is ordinary API usage.
- **`--api-key` wins for that run.** `pi --api-key <key> --model mistral/<id>` uses your API key instead of the subscription. The key can end up in your shell history.
- **`/logout` only removes the key from Pi.** It stays valid at Mistral until you revoke it in the console. The session keeps its model until you pick another one.
- **Signed-in requests carry plan-attribution metadata.** Each request adds the client metadata Mistral Vibe sends, so usage draws on your plan's Vibe Code budget; see [Usage and billing](#usage-and-billing).
- **The model list follows the Mistral API.** While signed in, the extension adds the chat models Mistral serves that Pi does not list yet, with the context window, output cap, image support, thinking levels and rates its documentation publishes. Successful discovery is cached for 24 hours in the Pi agent directory, failures back off for five minutes, and refreshes run in the background at session, model-selection and turn boundaries. The extension never overrides a model Pi already lists.
- **Pi shows the plan budget.** While signed in, the footer carries the remaining Vibe Code budget and its reset date, a warning appears near exhaustion, and `/mistral-subscription-status` prints the plan, both budgets and pay-as-you-go state. Successful reads are cached for ten minutes and failures back off for one minute. The footer is cleared after logout. `PI_OFFLINE` disables these reads as well as catalog discovery.
- **Run `/logout` before you remove this package.** Pi cannot use a stored sign-in without it and leaves `mistral` unavailable, even with `MISTRAL_API_KEY` set.

Without a sign-in, this package changes nothing about the `mistral` provider.

## Usage and billing

Mistral plans include a monthly usage budget shared across Studio, the API and Vibe Code, so this is not a flat rate. Pay-as-you-go is off by default.

Mistral decides per request which budget a completion draws from: only requests that carry client metadata (`metadata.call_type`, the field Mistral Vibe sends on every completion) count against the plan's **Vibe Code** budget. Requests without it count as **Completion** API usage, and once that API budget is exhausted the API answers `402 budget exhausted` — even with the same key that keeps working in Vibe. Checked against the live API on 2026-11-19: any non-empty `call_type` moves billing to the plan budget, and its value is not validated.

So while you are signed in, this package routes every `mistral` request through Pi's native streaming with Vibe's metadata (`call_type: "main_call"`, `call_source: "vibe_code"`, `host_kind: "local"`) added. The transport itself is untouched Pi code; without a sign-in, or with `--api-key`, requests go out exactly as Pi ships them and bill as ordinary API usage.

Pi's extension API exposes this override as `streamSimple` and routes both stream forms through it. Raw Mistral `reasoningEffort` and `promptMode` options are detected and delegated to the native raw `stream` implementation. Other SDK callers should prefer the provider-neutral `streamSimple` options rather than relying on raw adapter-specific fields.

Pi shows the API-equivalent price of what you use. That figure is not a bill: Pi models cost in US dollars, so a discovered model carries Mistral's published USD rate when one is available. `/mistral-subscription-status` also prints the euro rate when it is available for that discovered model; built-in Pi models do not gain a documentation-derived euro rate. A zero or missing rate means “not published”, not “free”. The plan budget stays in the currency Mistral bills it in.

## Model reference

Pi's catalog supplies model availability, reasoning levels, image support, and output limits for the built-in `mistral` provider. When you sign in, the extension hides IDs that Mistral rejected during a subscription check on 2026-10-31, and adds the models Mistral serves beyond Pi's catalog.

Discovery keeps Pi's metadata wherever Pi has it. For a model Pi does not list, the extension takes the ID, thinking levels, image support, context window and `max_context_length` from `GET /v1/models`, and the output cap plus the rates from Mistral's documentation pages (`docs.mistral.ai/llms/models/<id>/llms.txt`). A model without a valid API context window is skipped rather than assigned an invented limit. A model without a documentation page is still added when its context is valid, with an output cap of at most 32 768 tokens, clamped to that context, and no published rate. Mistral serves one model under several names; the extension adds one entry per model, under the name Mistral's documentation lists first.

Network use while signed in: one `GET /v1/models`, one documentation pricing index, and one or more candidate documentation pages per added model or alias. Successful reads are cached for 24 hours and failed refreshes back off for five minutes. Refreshes run in the background, including after a mid-session login and at turn boundaries. `PI_OFFLINE` disables all of it using Pi's presence-based semantics (even `PI_OFFLINE=0` means offline), and an API-key setup never reaches it.

Older Pi versions may need to fetch the online catalog before models such as Large 4 and GLM 5.3 appear. Open `/model` in an interactive session to refresh the catalog. Print mode uses Pi's bundled catalog and any catalog it has already fetched.

Small does not always see images: it often answers that it received none, more so with reasoning on, and Mistral's API does the same without Pi. Use `--thinking off` and retry, or pick Medium 3.5 for images.

## Migrate from `mistral-subscription`

Earlier releases added a separate provider called `mistral-subscription`. It still works in this release and is deprecated:

1. Run `/login`, and sign in to **Mistral**.
2. Replace `mistral-subscription/` with `mistral/` in your settings, such as `enabledModels` and `defaultModel`, and `defaultProvider` with `mistral`.
3. Run `/logout` and remove the old `mistral-subscription` entry. Do not revoke its key in the Mistral console: the new sign-in returned the same key in our check, so revoking it would end both.

`devstral-small-latest` has no equivalent in Pi's catalog; `devstral-latest` and `devstral-medium-latest` work. A session that was started with the old provider keeps using it. If you remove the package, or a later release drops that provider, Pi moves such sessions and defaults to another model or provider without a clear warning, so migrate first.

## Compatibility

- **Pi**: 0.99.0 or newer (`peerDependencies`). CI installs Pi 1.4.0 from the committed lockfile.
- **Node.js**: 22.19.0 or newer (`engines`). CI runs Node 22 on Ubuntu 24.04.
- **Mistral**: a Pro or higher subscription with access through Mistral AI Studio.

## Development

```sh
npm ci --ignore-scripts
npm run check   # format and lint, tests, typecheck, secret scan, pack check
```

Run one test file:

```sh
node --test --import tsx tests/models.test.ts
```

`.agents/setup` installs dependencies and enables the pre-push hook (`git config core.hooksPath .githooks`), which runs the gate before every push.

Project layout:

- `extensions/mistral-subscription/index.ts`: the Pi extension entry point. It adds the sign-in to the built-in `mistral` provider, keeps the deprecated `mistral-subscription` provider and registers the `/mistral-subscription-status` command.
- `src/mistral-overlay.ts`: model IDs to hide while signed in, and the merge that appends discovered models without overriding Pi's.
- `src/mistral-catalog.ts`: the discovery read (`GET /v1/models` plus Mistral's documentation pages), its mapping to Pi models, and the on-disk cache.
- `src/mistral-transport.ts`: the sign-in-gated wrapper over Pi's native mistral streaming that adds the plan-attribution metadata to each request.
- `src/mistral-budget.ts`: reads Mistral's billing endpoints for the plan budget shown in the footer, the status command and the exhaustion warning.
- `src/models.ts`: the fixed model list of the deprecated provider.
- `src/mistral-oauth.ts`: the `/login` flow. It mirrors Mistral Vibe's browser sign-in: it starts a sign-in process on `console.mistral.ai`, polls until you finish in the browser, then exchanges the result for an API key that Pi stores.
- `tests/`: `node:test` suites run through `tsx`.
  The OAuth tests inject a fake `fetch`.
  Streaming tests use a loopback HTTP server to verify serialized requests;
  no tests contact Mistral or use real credentials.

### Change models

Pi owns the catalog, and `src/mistral-catalog.ts` completes it from Mistral's own API. If a model is missing while you are signed in, first check what Mistral serves and what its documentation says:

```sh
curl -s https://api.mistral.ai/v1/models -H "Authorization: Bearer $MISTRAL_API_KEY" | jq '.data[].id'
curl -s https://docs.mistral.ai/llms/models/<api-model-id>/llms.txt
```

A model the API lists but Pi still does not show usually means a stale cache: delete `${PI_CODING_AGENT_DIR:-~/.pi/agent}/mistral-catalog-cache.json` and start a session. If the documentation page is missing, the model is added with defaults instead.

Known model IDs and their limits stay documented here: if you confirm that a subscription key cannot use a listed model, add it to [`src/mistral-overlay.ts`](src/mistral-overlay.ts) and extend `tests/mistral-overlay.test.ts`. Live requests spend subscription quota and require the owner's authorization. Once authorized, sign in with `/login` and run:

```sh
pi -e . --model mistral/<api-model-id>
```

Useful references when Mistral changes things:

- [Mistral Vibe source](https://github.com/mistralai/mistral-vibe): `vibe/core/config/vibe_schema.py` (`DEFAULT_MODELS`) shows which models Vibe ships, `vibe/core/telemetry/types.py` holds the request metadata this package mirrors, and its browser-auth code is the reference for the sign-in flow.
- [Mistral changelog](https://docs.mistral.ai/resources/changelogs): new model ids and deprecations.
- pi-ai's `mistral-conversations` provider: how requests, reasoning and streaming are sent.

## Contributing, support and security

- Bugs and feature requests: [open an issue](https://github.com/EmmanuelARB/pi-mistral-subscription/issues/new/choose). Issues are triaged and pull requests reviewed within 7 days.
- See the [contributor guide](https://github.com/EmmanuelARB/pi-mistral-subscription/blob/main/CONTRIBUTING.md) for development checks and the verification skill. Everyone taking part follows the [Code of Conduct](https://github.com/EmmanuelARB/pi-mistral-subscription/blob/main/CODE_OF_CONDUCT.md).
- Vulnerabilities: report privately as described in [SECURITY.md](https://github.com/EmmanuelARB/pi-mistral-subscription/blob/main/SECURITY.md).

## Licence

[MIT](LICENSE)
