/**
 * Create a Vapi assistant that hears and speaks through your bridge: a Hausa pharmacy line.
 *
 * Needs VAPI_API_KEY (a private key), VAPI_SECRET (the bridge's secret) and BRIDGE_URL (the
 * bridge's public https URL). Run: npm run create-assistant
 */
import 'dotenv/config';

const INSTRUCTIONS = `You answer phone calls for a pharmacy. Speak Hausa, and switch to the
caller's language if they use Nigerian English or Pidgin. Start by greeting the caller and
asking how you can help. Keep each reply to one or two short sentences. Write Hausa with its
hooked letters (ɓ, ɗ, ƙ), because the voice reads exactly what you write. You can say whether a
medicine is usually in stock and repeat what the label says, but never suggest a dose of your
own: for anything about dosing, side effects or children, tell the caller to speak to the
pharmacist.`.replace(/\s*\n\s*/g, ' ');

const { VAPI_API_KEY, VAPI_SECRET, BRIDGE_URL, VAPI_CREDENTIAL_ID } = process.env;
if (!VAPI_API_KEY || !VAPI_SECRET || !BRIDGE_URL?.startsWith('https://')) {
  throw new Error('Set VAPI_API_KEY, VAPI_SECRET and BRIDGE_URL (https://...) first');
}
const bridge = BRIDGE_URL.replace(/\/+$/, '');

async function vapi<T>(path: string, body: unknown): Promise<T> {
  const resp = await fetch(`https://api.vapi.ai${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${VAPI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`Vapi ${path} answered ${resp.status}: ${await resp.text()}`);
  return (await resp.json()) as T;
}

const credentialId =
  VAPI_CREDENTIAL_ID ??
  (
    await vapi<{ id: string }>('/credential', {
      provider: 'custom-credential',
      name: 'plotweaver-bridge',
      authenticationPlan: { type: 'bearer', token: VAPI_SECRET },
    })
  ).id;

const assistant = await vapi<{ id: string }>('/assistant', {
  name: 'Hausa pharmacy line',
  firstMessageMode: 'assistant-speaks-first-with-model-generated-message',
  model: {
    provider: 'openai',
    model: 'gpt-4o',
    messages: [{ role: 'system', content: INSTRUCTIONS }],
  },
  transcriber: {
    provider: 'custom-transcriber',
    server: {
      url: `${bridge.replace(/^https:/, 'wss:')}/transcriber?domain=medical&endpoint_ms=600`,
      // Vapi doesn't send the custom credential when it opens this WebSocket, so send the secret as a header.
      headers: { Authorization: `Bearer ${VAPI_SECRET}` },
    },
  },
  voice: {
    provider: 'custom-voice',
    server: {
      url: `${bridge}/voice?language=ha&voice=maryam&mode=speed`,
      credentialId,
      timeoutSeconds: 30,
    },
  },
});

console.log(`credential ${credentialId}`);
console.log(`assistant ${assistant.id}: https://dashboard.vapi.ai/assistants/${assistant.id}`);
