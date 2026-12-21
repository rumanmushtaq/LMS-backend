import { hmsManagementToken, RoomUser, TOKEN_TTL_SECONDS } from './video-tokens';

/**
 * Rooms on the services that need one created server-side before anyone can
 * join (Daily and 100ms). LiveKit, Stream and Agora create rooms on first join.
 */

type FetchFn = typeof fetch;

async function readJson(res: Response, what: string): Promise<any> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${what} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : {};
}

const DAILY_API = 'https://api.daily.co/v1';

/**
 * Create the class's Daily room, or fetch it if it already exists. Rooms are
 * private (a meeting token is needed) and expire after the class.
 */
export async function dailyRoomUrl(
  apiKey: string,
  name: string,
  expiresAt: Date,
  maxParticipants: number,
  fetchFn: FetchFn = fetch,
): Promise<string> {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  const existing = await fetchFn(`${DAILY_API}/rooms/${name}`, { headers });
  if (existing.ok) return (await readJson(existing, 'Daily room lookup')).url;

  const created = await fetchFn(`${DAILY_API}/rooms`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name,
      privacy: 'private',
      properties: {
        exp: Math.floor(expiresAt.getTime() / 1000),
        max_participants: maxParticipants,
        enable_prejoin_ui: false,
        enable_recording: false,
      },
    }),
  });
  return (await readJson(created, 'Daily room create')).url;
}

/** A Daily meeting token for one user in one room. */
export async function dailyMeetingToken(
  apiKey: string,
  roomName: string,
  user: RoomUser,
  fetchFn: FetchFn = fetch,
): Promise<string> {
  const res = await fetchFn(`${DAILY_API}/meeting-tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      properties: {
        room_name: roomName,
        user_id: user.id,
        user_name: user.name,
        is_owner: user.isTutor && !user.viewOnly,
        // A TV only receives, and is not listed among the people.
        ...(user.viewOnly
          ? { start_video_off: true, start_audio_off: true, permissions: { canSend: false, hasPresence: false } }
          : {}),
        exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
      },
    }),
  });
  return (await readJson(res, 'Daily meeting token')).token;
}

const HMS_API = 'https://api.100ms.live/v2';

/** Create (or reuse — 100ms returns the same room for the same name) a room. */
export async function hmsRoomId(
  accessKey: string,
  appSecret: string,
  templateId: string,
  name: string,
  fetchFn: FetchFn = fetch,
): Promise<string> {
  const res = await fetchFn(`${HMS_API}/rooms`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hmsManagementToken(accessKey, appSecret)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name, template_id: templateId }),
  });
  return (await readJson(res, '100ms room create')).id;
}
