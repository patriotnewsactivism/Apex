// Mints a short-lived Anam session token for the webinar's interactive video host.
// The API key never reaches the browser; the client streams with @anam-ai/js-sdk.
export type AnamEnv = Record<string, string | undefined>;

export function webinarAvatarProvider(env: AnamEnv = process.env): 'anam' | 'tavus' {
  return String(env.AVATAR_PROVIDER ?? '').trim().toLowerCase() === 'tavus' ? 'tavus' : 'anam';
}

export type AnamPersonaOverrides = {
  /** Per-webinar avatar (selected in the portal); falls back to ANAM_AVATAR_ID. */
  avatarId?: string | null;
  /** A saved persona is the authoritative identity; use a session-local copy for webinar instructions. */
  sourcePersonaId?: string | null;
  voiceId?: string | null;
  personaName?: string | null;
  /** Per-webinar presenter prompt; falls back to ANAM_SYSTEM_PROMPT. */
  systemPrompt?: string | null;
  /** Optional per-webinar spoken greeting; the avatar speaks first. */
  initialMessage?: string | null;
  /** false = the saved persona waits silently (the webinar stage drives speech with talk()). */
  skipGreeting?: boolean;
};

export async function createAnamSessionToken(
  env: AnamEnv = process.env,
  request: typeof fetch = fetch,
  overrides: AnamPersonaOverrides = {},
): Promise<string> {
  const apiKey = env.ANAM_API_KEY;
  if (!apiKey) throw new Error('Anam is not configured (ANAM_API_KEY).');
  const base = env.ANAM_API_BASE || 'https://api.anam.ai';
  const sourceId = overrides.sourcePersonaId;
  let saved: {
    id?: string; name?: string; avatar?: { id?: string }; voice?: { id?: string };
    llmId?: string; avatarModel?: string; languageCode?: string; voiceSpeed?: number;
    directorNotes?: object; voiceDetectionOptions?: object; voiceGenerationOptions?: object;
  } | null = null;
  if (sourceId) {
    const lookup = await request(new URL('/v1/personas/' + encodeURIComponent(sourceId), base), {
      headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(12000),
    });
    if (!lookup.ok) throw new Error('Configured webinar persona could not be loaded.');
    saved = await lookup.json() as { id?: string; name?: string; avatar?: { id?: string }; voice?: { id?: string }; llmId?: string; avatarModel?: string; languageCode?: string; voiceSpeed?: number; directorNotes?: object; voiceDetectionOptions?: object; voiceGenerationOptions?: object };
    if (saved?.id !== sourceId || !saved.avatar?.id || !saved.voice?.id || !saved.llmId) {
      throw new Error('Configured webinar persona is missing its avatar, voice or model.');
    }
  }
  const avatarId = saved?.avatar?.id || overrides.avatarId || env.ANAM_AVATAR_ID;
  if (!avatarId) throw new Error('Anam is not configured (ANAM_AVATAR_ID).');
  const personaConfig: Record<string, unknown> = {
    name: saved?.name || overrides.personaName || env.ANAM_PERSONA_NAME || 'Marcus Cole',
    avatarId,
  };
  const voiceId = saved?.voice?.id || overrides.voiceId || env.ANAM_VOICE_ID;
  if (voiceId) personaConfig.voiceId = voiceId;
  if (saved?.llmId || env.ANAM_LLM_ID) personaConfig.llmId = saved?.llmId || env.ANAM_LLM_ID;
  if (saved && sourceId) {
    // Anam permits a runtime persona config carrying its source persona ID. Preserve identity settings,
    // but do not expose the saved persona's private tools to public webinar attendees.
    Object.assign(personaConfig, { type: 'ephemeral', personaId: sourceId, skipGreeting: overrides.skipGreeting ?? false,
      ...(saved.avatarModel ? { avatarModel: saved.avatarModel } : {}),
      ...(saved.languageCode ? { languageCode: saved.languageCode } : {}),
      ...(typeof saved.voiceSpeed === 'number' ? { voiceSpeed: saved.voiceSpeed } : {}),
      ...(saved.directorNotes ? { directorNotes: saved.directorNotes } : {}),
      ...(saved.voiceDetectionOptions ? { voiceDetectionOptions: saved.voiceDetectionOptions } : {}),
      ...(saved.voiceGenerationOptions ? { voiceGenerationOptions: saved.voiceGenerationOptions } : {}),
    });
  }
  const systemPrompt = overrides.systemPrompt || env.ANAM_SYSTEM_PROMPT;
  if (systemPrompt) personaConfig.systemPrompt = systemPrompt;
  if (overrides.initialMessage) personaConfig.initialMessage = overrides.initialMessage;
  const response = await request(new URL('/v1/auth/session-token', env.ANAM_API_BASE || 'https://api.anam.ai'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ personaConfig }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Anam session token request failed (${response.status}).`);
  const { sessionToken } = (await response.json()) as { sessionToken?: unknown };
  if (typeof sessionToken !== 'string' || !sessionToken) throw new Error('Anam returned no session token.');
  return sessionToken;
}
