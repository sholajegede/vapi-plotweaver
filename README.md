# vapi-plotweaver

[![npm](https://img.shields.io/npm/v/vapi-plotweaver)](https://www.npmjs.com/package/vapi-plotweaver)
[![Node](https://img.shields.io/node/v/vapi-plotweaver)](https://www.npmjs.com/package/vapi-plotweaver)
[![CI](https://github.com/sholajegede/vapi-plotweaver/actions/workflows/ci.yml/badge.svg)](https://github.com/sholajegede/vapi-plotweaver/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](https://github.com/sholajegede/vapi-plotweaver/blob/main/LICENSE)

[Plotweaver](https://www.plotweaver.app) speech-to-text and text-to-speech for [Vapi](https://vapi.ai) assistants.

With it, a Vapi assistant can hear and speak Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English, including speech that switches between them mid-sentence, and speak 86 languages in total. It runs on Plotweaver's STORM models: STORM ASR 2.0 for listening and STORM v1.5 / Gust for speaking.

Vapi doesn't offer Plotweaver as a built-in provider, but it lets an assistant use any speech service through two hooks: a custom transcriber, which streams the call's audio to a WebSocket you host, and a custom voice, which posts the text to speak to an HTTP endpoint you host. This package is the server behind both hooks. Run it with one command, point your assistant at it, and a caller in Kano who says "Sannu, I want to refill my prescription" is understood and answered in Hausa.

> Community bridge. Not maintained by Vapi or Plotweaver.

## How it fits

![How the bridge fits into a Vapi call: Vapi streams the call audio to the bridge's /transcriber WebSocket, which sends each channel to Plotweaver's real-time transcription and returns labelled transcripts; Vapi posts each reply to the bridge's /voice endpoint, which streams Plotweaver's speech back at the sample rate Vapi asked for.](https://raw.githubusercontent.com/sholajegede/vapi-plotweaver/main/docs/architecture.png)

- **`/transcriber`** receives the call as Vapi sends it: stereo audio with the caller on one channel and the assistant on the other. Each channel goes to its own Plotweaver real-time stream, in 40 ms frames, and each sentence Plotweaver finishes goes back to Vapi as a `final` transcript labelled with its channel. Vapi answers the caller's sentences, and records the assistant's as what the assistant actually said, which is how it builds the conversation history. Vapi's own voice detection lets the caller interrupt the assistant.
- **`/voice`** receives each reply Vapi wants spoken and returns raw audio at the sample rate Vapi asked for. In the five Nigerian languages the audio streams as Plotweaver generates it, with the first audio in about a tenth of a second on STORM Gust. Other languages come back from Plotweaver as one file per reply. Either way, the bridge resamples Plotweaver's audio to Vapi's rate, from 8 kHz phone audio up to 44.1 kHz.

## Run the bridge

You need Node.js 22 or later and two secrets:

- A Plotweaver API key, from the [Plotweaver app](https://app.plotweaver.app) under API keys.
- A secret of your own that Vapi will send to the bridge, so no one else can spend your Plotweaver credits. Generate one with `openssl rand -hex 32`.

```bash
export PLOTWEAVER_API_KEY=pw_live_...
export VAPI_SECRET=your-generated-secret
npx vapi-plotweaver
```

The bridge listens on port 8080. Vapi has to reach it over the internet, so deploy it to any host that runs Node.js or Docker (a [`Dockerfile`](https://github.com/sholajegede/vapi-plotweaver/blob/main/Dockerfile) is included), or, to try it from your own machine, open a tunnel with `cloudflared tunnel --url http://localhost:8080` and use the `https://` address it prints.

| Variable                  | Default  | What it does                                                         |
| ------------------------- | -------- | -------------------------------------------------------------------- |
| `PLOTWEAVER_API_KEY`      | required | Your Plotweaver key.                                                 |
| `VAPI_SECRET`             | required | The secret Vapi sends with every request.                            |
| `PORT`                    | `8080`   | Port to listen on.                                                   |
| `PLOTWEAVER_LANGUAGE`     | none     | Default language for `/voice`, for example `ha`.                     |
| `PLOTWEAVER_VOICE`        | none     | Default voice for `/voice`, for example `maryam`.                    |
| `PLOTWEAVER_STT_LANGUAGE` | detected | Pin `/transcriber` to one language. Plotweaver detects it otherwise. |

## Point an assistant at it

In the Vapi dashboard, add a custom credential of type **Bearer Token** with your `VAPI_SECRET` as the token, and note its ID. Then set the assistant's transcriber and voice through the Vapi API. The transcriber sends the secret as a header instead, because Vapi doesn't send custom credentials when it opens the transcriber WebSocket:

```json
{
  "transcriber": {
    "provider": "custom-transcriber",
    "server": {
      "url": "wss://your-bridge.example.com/transcriber?domain=medical",
      "headers": { "Authorization": "Bearer your-vapi-secret" }
    }
  },
  "voice": {
    "provider": "custom-voice",
    "server": {
      "url": "https://your-bridge.example.com/voice?language=ha&voice=maryam&mode=speed",
      "credentialId": "your-credential-id",
      "timeoutSeconds": 30
    }
  }
}
```

Each assistant picks its language and voice in these URLs, so one bridge serves a Yoruba assistant and a Hausa assistant side by side. The bridge accepts the secret as `Authorization: Bearer` or `X-Vapi-Secret`, and logs the header names (never the values) of any request it refuses, so a missing secret shows up in its output. The Vapi dashboard can't edit custom transcribers, so change them through the API.

Tell the assistant's model to write Yoruba with full tone marks and dotted letters, Igbo with its dotted letters and Hausa with its hooked letters (ɓ, ɗ, ƙ). The voice reads exactly what it is given.

[`examples/create-assistant.ts`](https://github.com/sholajegede/vapi-plotweaver/blob/main/examples/create-assistant.ts) does all of this for you: it creates the credential and a Hausa pharmacy assistant through the Vapi API. [`examples/smoke-test.ts`](https://github.com/sholajegede/vapi-plotweaver/blob/main/examples/smoke-test.ts) checks your Plotweaver key without a Vapi account: it plays Vapi's part against a local bridge, asking `/voice` for a Hausa sentence and sending it back to `/transcriber` as the caller's side of a stereo call.

## Options per assistant

Add these to the URLs as query parameters.

`/transcriber`:

| Parameter     | Default  | What it does                                                                                                                                                           |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`    | detected | `yo`, `ha`, `ig`, `pcm` or `en`. Plotweaver detects these itself, including a caller who mixes them, so most assistants leave it out.                                  |
| `endpoint_ms` | `700`    | Pause that ends a sentence, 200 to 5000 ms. Lower answers faster; higher lets slow speakers pause.                                                                     |
| `domain`      | none     | `medical` adds drug names, Nigerian brands, lab tests and prescription short forms.                                                                                    |
| `format`      | `smart`  | `smart` writes numbers, money, dates and phone numbers as digits (`₦20,000`, `250 mg`). `verbatim` writes them as said.                                                |
| `keyterms`    | none     | Comma-separated words the caller may say, such as product or medicine names. Add how a term is said with `Lonart\|lo nat`.                                             |
| `partials`    | `false`  | Also send Plotweaver's interim text. Vapi treats every transcript as the caller still talking, so interim text that arrives after Vapi has started a reply cancels it. |

`/voice`:

| Parameter   | Default               | What it does                                                                                                                                       |
| ----------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`  | `PLOTWEAVER_LANGUAGE` | `yo`, `ha`, `ig`, `pcm`, `en`, `sw` and the other languages Plotweaver speaks.                                                                     |
| `voice`     | language default      | A voice id (`aderonke`), its name or a cloned voice id. Every built-in Nigerian voice speaks all five Nigerian languages.                          |
| `model`     | auto                  | Pin `storm-v1`, `storm-gust`, `storm-v3` or `storm-ensemble`. See Plotweaver's [model list](https://app.plotweaver.app/docs#services-at-a-glance). |
| `mode`      | Plotweaver's default  | `speed` for the lowest latency, `quality` for the most natural voice. Nigerian languages only.                                                     |
| `normalize` | `true`                | Reads currency, numbers, units and dates as words (`₦5.75 million` becomes "five point seven five million naira").                                 |
| `fast`      | `false`               | Skip quality retries on whole-file languages for lower latency.                                                                                    |

Default voices: `aderonke` (Yoruba), `maryam` (Hausa), `chinwe` (Igbo), `ufuoma` (Pidgin), `bisola` (Nigerian English). The full list is at `GET https://api.plotweaver.app/v1/voices`.

## Add it to your own server

If you already run a Node.js server for Vapi webhooks, mount the bridge on it instead of running a second process:

```ts
import express from 'express';
import { createBridge } from 'vapi-plotweaver';

const bridge = createBridge({
  secret: process.env.VAPI_SECRET!,
  voice: { language: 'yo', voice: 'aderonke' },
});

const app = express();
app.use(bridge.handleRequest);
const server = app.listen(8080);
server.on('upgrade', (req, socket, head) => {
  if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
});
```

Mount `handleRequest` before any body parser such as `express.json()`, because it reads the request body itself. It answers `POST /voice` and `GET /health` and passes every other request on. `handleUpgrade` accepts the `/transcriber` WebSocket and returns `false` for other paths. Both paths can be renamed with the `voicePath` and `transcriberPath` options.

## What to know before production

- **Keys stay on the bridge.** Vapi never sees your Plotweaver key, and the bridge refuses any request without your secret.
- **Limits.** One Plotweaver account holds up to 8 real-time transcription connections and 12 speech streams at once, and each call uses two transcription connections, one per channel, so one account carries 4 calls at a time. When Plotweaver is at capacity, `/voice` answers 503 so Vapi can fall back to another voice if the assistant has a `fallbackPlan`, and `/transcriber` waits for Plotweaver's `retry_after_s` and tries again.
- **Billing.** Transcription is billed per second of audio, on both channels. Streaming speech bills the whole reply once audio has started. If Vapi closes a voice request before the audio ends, the bridge cancels the Plotweaver request too.
- **Long calls.** A transcription stream carries up to 30 minutes of audio. The bridge opens a new stream when Plotweaver ends one, and after a dropped connection it resends the caller's audio since the last finished sentence, so a sentence in progress is not lost.
- **Real-time languages.** Live transcription covers the five Nigerian languages. Speech covers 86 languages; outside the Nigerian five it arrives as one file per reply, so the first audio takes longer.

## Development

```bash
npm install
npm test
npm run lint
npm run typecheck
npm run build
```

The tests run against a local fake of the Plotweaver API and a fake Vapi caller, so they need no keys. CI runs the same checks on Node.js 22 and 24. Changes are listed in [CHANGELOG.md](https://github.com/sholajegede/vapi-plotweaver/blob/main/CHANGELOG.md).

## License

Apache-2.0
