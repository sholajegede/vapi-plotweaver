# Changelog

## 0.1.0

First release.

- `/transcriber`: a Vapi custom transcriber over Plotweaver's real-time WebSocket in Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English. Transcribes the caller and assistant channels on separate Plotweaver streams, returns each finished sentence as a final transcript labelled with its channel (interim caller text on request), supports word lists, the medical domain and smart or verbatim formatting, reconnects when Plotweaver ends a stream, resends unfinished audio after a dropped connection, and waits for `retry_after_s` when Plotweaver is busy.
- `/voice`: a Vapi custom voice that streams Plotweaver speech in the five Nigerian languages and returns whole-file speech in the other languages, resampled to the rate Vapi asks for.
- Bearer token and `X-Vapi-Secret` authentication, per-assistant options in the endpoint URLs, a `vapi-plotweaver` command, a Dockerfile, and `createBridge()` for mounting both endpoints on an existing server.
