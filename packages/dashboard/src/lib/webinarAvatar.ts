// Animated talking avatar for the hands-free webinar stage (Anam).
// The server mints a session token for the saved "Marcus Cole webinar" persona; the
// browser streams it with @anam-ai/js-sdk and makes the avatar speak each presenter
// line verbatim with talk(), so the webinar script stays exactly as written.
// Every failure returns null / false so the stage falls back to the still image + TTS.

// Same pinned SDK version the public webinar room uses (AnamWebinarHost).
const ANAM_SDK_URL = 'https://esm.sh/@anam-ai/js-sdk@4.29.1';
const API = '/api';

type StreamEvent = { role?: string; endOfSpeech?: boolean; interrupted?: boolean };
export type AnamStageClient = {
  streamToVideoElement: (id: string) => Promise<void>;
  stopStreaming: () => Promise<void>;
  talk: (content: string) => Promise<void>;
  interruptPersona?: () => void;
  addListener: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
};
type AnamSdk = { createClient: (token: string, options?: Record<string, unknown>) => AnamStageClient };

export type StageAvatar = {
  client: AnamStageClient;
  personaId: string | null;
  /** Speak one presenter line; resolves when the avatar finishes speaking. */
  speak: (text: string) => Promise<void>;
  stop: () => void;
};

export async function requestStageAvatarSession(avatar: string, draft: unknown): Promise<{ sessionToken: string; personaId: string | null } | null> {
  try {
    const token = localStorage.getItem('apex_token');
    const res = await fetch(API + '/webinar/admin/builder/avatar-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ avatar, draft }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { available?: boolean; sessionToken?: string; personaId?: string | null };
    if (!data.available || !data.sessionToken) return null;
    return { sessionToken: data.sessionToken, personaId: data.personaId ?? null };
  } catch { return null; }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export async function connectStageAvatar(videoElementId: string, avatar: string, draft: unknown, connectTimeoutMs = 20000): Promise<StageAvatar | null> {
  const session = await requestStageAvatarSession(avatar, draft);
  if (!session) return null;
  let client: AnamStageClient | null = null;
  try {
    const sdk = (await withTimeout(import(/* @vite-ignore */ ANAM_SDK_URL), connectTimeoutMs)) as AnamSdk;
    // Presenter lines are driven by the stage; the avatar's mic stays off so it never answers on its own.
    client = sdk.createClient(session.sessionToken, { disableInputAudio: true });
    const c = client;
    await withTimeout(c.streamToVideoElement(videoElementId), connectTimeoutMs);
    let closed = false;
    c.addListener('CONNECTION_CLOSED', () => { closed = true; });
    const stop = () => { closed = true; void c.stopStreaming().catch(() => {}); };
    const speak = (text: string) => new Promise<void>((resolve, reject) => {
      if (closed) { reject(new Error('avatar session closed')); return; }
      let started = false;
      const words = text.trim().split(/\s+/).length;
      // Safety cap only; normal completion is the persona's endOfSpeech event.
      const cap = setTimeout(() => finish(), 4000 + words * 700);
      const listener = (...args: unknown[]) => {
        const ev = args[0] as StreamEvent | undefined;
        if (!ev || (ev.role && ev.role !== 'persona')) return;
        started = true;
        if (ev.endOfSpeech || ev.interrupted) finish();
      };
      function finish() {
        clearTimeout(cap);
        c.removeListener?.('MESSAGE_STREAM_EVENT_RECEIVED', listener);
        resolve();
      }
      c.addListener('MESSAGE_STREAM_EVENT_RECEIVED', listener);
      c.talk(text).catch((e) => { clearTimeout(cap); c.removeListener?.('MESSAGE_STREAM_EVENT_RECEIVED', listener); reject(e); });
      void started;
    });
    return { client: c, personaId: session.personaId, speak, stop };
  } catch {
    void client?.stopStreaming().catch(() => {});
    return null;
  }
}
