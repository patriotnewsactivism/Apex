// Animated talking avatar for the hands-free webinar stage (Anam).
// The server mints a session token for the saved "Marcus Cole webinar" persona; the
// browser streams it with @anam-ai/js-sdk and makes the avatar speak each presenter
// line verbatim with talk(), so the webinar script stays exactly as written.
// Every failure returns null / rejects so the stage falls back to the still image + TTS.

// Same pinned SDK version the public webinar room uses (AnamWebinarHost).
const ANAM_SDK_URL = 'https://esm.sh/@anam-ai/js-sdk@4.29.1';
const API = '/api';
// Deadline for the session-token request, including reading the response body.
const TOKEN_TIMEOUT_MS = 15000;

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
  /** Speak one presenter line; resolves when the avatar finishes speaking, rejects on drop, stall or stop. */
  speak: (text: string) => Promise<void>;
  stop: () => void;
};

export async function requestStageAvatarSession(avatar: string, draft: unknown, timeoutMs = TOKEN_TIMEOUT_MS): Promise<{ sessionToken: string; personaId: string | null } | null> {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => { ctl?.abort(); resolve(null); }, timeoutMs);
  });
  const request = (async () => {
    try {
      const token = localStorage.getItem('apex_token');
      const res = await fetch(API + '/webinar/admin/builder/avatar-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ avatar, draft }),
        ...(ctl ? { signal: ctl.signal } : {}),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { available?: boolean; sessionToken?: string; personaId?: string | null };
      if (!data.available || !data.sessionToken) return null;
      return { sessionToken: data.sessionToken, personaId: data.personaId ?? null };
    } catch { return null; }
  })();
  try {
    return await Promise.race([request, deadline]);
  } finally { clearTimeout(timer); }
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
    let closed = false;
    let pendingFail: ((reason: Error) => void) | null = null;
    const closeNow = () => {
      closed = true;
      const fail = pendingFail;
      pendingFail = null;
      fail?.(new Error('avatar session closed'));
    };
    // In SDK 4.29.1 streamToVideoElement() starts the connection and returns before it is
    // established, and talk() rejects while the peer connection is null. Register readiness
    // listeners first, then wait for CONNECTION_ESTABLISHED within the deadline.
    let markReady: () => void = () => {};
    let markFailed: (e: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => { markReady = resolve; markFailed = reject; });
    ready.catch(() => {});
    const onReady = () => markReady();
    const onClosedBeforeReady = () => { closeNow(); markFailed(new Error('avatar connection closed')); };
    c.addListener('CONNECTION_ESTABLISHED', onReady);
    c.addListener('CONNECTION_CLOSED', onClosedBeforeReady);
    try {
      await withTimeout(Promise.all([c.streamToVideoElement(videoElementId), ready]).then(() => undefined), connectTimeoutMs);
    } finally {
      c.removeListener?.('CONNECTION_ESTABLISHED', onReady);
      c.removeListener?.('CONNECTION_CLOSED', onClosedBeforeReady);
    }
    if (closed) throw new Error('avatar connection closed');
    c.addListener('CONNECTION_CLOSED', () => { closeNow(); });
    const stop = () => { closeNow(); void c.stopStreaming().catch(() => {}); };
    const speak = (text: string) => new Promise<void>((resolve, reject) => {
      if (closed) { reject(new Error('avatar session closed')); return; }
      const words = text.trim().split(/\s+/).length;
      let settled = false;
      const cleanup = () => {
        clearTimeout(cap);
        c.removeListener?.('MESSAGE_STREAM_EVENT_RECEIVED', listener);
        if (pendingFail === fail) pendingFail = null;
      };
      const succeed = () => { if (settled) return; settled = true; cleanup(); resolve(); };
      const fail = (e: Error) => { if (settled) return; settled = true; cleanup(); reject(e); };
      // Safety cap: if no endOfSpeech arrives, the line stalled, so reject and let the stage use TTS.
      const cap = setTimeout(() => fail(new Error('avatar speech timed out')), 4000 + words * 700);
      const listener = (...args: unknown[]) => {
        const ev = args[0] as StreamEvent | undefined;
        if (!ev || (ev.role && ev.role !== 'persona')) return;
        if (ev.interrupted) { fail(new Error('avatar speech interrupted')); return; }
        if (ev.endOfSpeech) succeed();
      };
      pendingFail = fail;
      c.addListener('MESSAGE_STREAM_EVENT_RECEIVED', listener);
      c.talk(text).catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
    });
    return { client: c, personaId: session.personaId, speak, stop };
  } catch {
    void client?.stopStreaming().catch(() => {});
    return null;
  }
}
