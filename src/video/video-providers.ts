import { ConfigService } from '@nestjs/config';

/**
 * Every video service a class room can run on, in the order the picker tries
 * them. The owner's rule: classes must never cost money, so each service with
 * a monthly free allowance carries that allowance as a limit, and the picker
 * moves on to the next service before the limit is reached.
 */
export const VIDEO_PROVIDERS = [
  'p2p',
  'livekit_cloud',
  'stream',
  'hms',
  'agora',
  'daily',
  'livekit_self',
  'meet',
] as const;

export type VideoProviderKey = (typeof VIDEO_PROVIDERS)[number];

/**
 * Not a room provider: a class too big for every two-way service falls back
 * to the one-way broadcast + Q&A the platform already has.
 */
export const BROADCAST = 'broadcast' as const;

/**
 * Biggest two-way class (tutor + 15 students). Beyond it the tutor talks to
 * a wall of thumbnails and the minutes run out fast; the broadcast + Q&A
 * serves big classes better and costs nothing.
 */
export const ROOM_PEOPLE_CAP = 16;

export interface VideoProviderDefaults {
  label: string;
  /** Free participant-minutes per calendar month; null = no limit. */
  monthlyLimitMinutes: number | null;
  /** Most people (tutor included) one class may have on this service. */
  maxParticipants: number;
  /** Most people in classes on this service at the same moment; null = no cap. */
  maxConcurrentParticipants: number | null;
}

/**
 * Starting values, from each service's pricing page (checked 2 Dec 2026).
 * Admins can change every one of them; these only fill in what was never set.
 */
export const PROVIDER_DEFAULTS: Record<VideoProviderKey, VideoProviderDefaults> = {
  // Browser to browser: no server carries the video, so no minutes to count.
  // Every person uploads a copy of their camera to every other person, which
  // a home connection manages for about five people.
  p2p: {
    label: 'Browser to browser',
    monthlyLimitMinutes: null,
    maxParticipants: 5,
    maxConcurrentParticipants: null,
  },
  // Free "Build" plan: 5,000 minutes, 100 people at once; it stops at the
  // limit instead of billing.
  livekit_cloud: {
    label: 'LiveKit Cloud',
    monthlyLimitMinutes: 5_000,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: 100,
  },
  // $100 of free usage a month. The pricing page does not say clearly how
  // many minutes that is, so this starts well below the lowest reading.
  stream: {
    label: 'Stream',
    monthlyLimitMinutes: 100_000,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: null,
  },
  hms: {
    label: '100ms',
    monthlyLimitMinutes: 10_000,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: null,
  },
  agora: {
    label: 'Agora',
    monthlyLimitMinutes: 10_000,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: null,
  },
  daily: {
    label: 'Daily',
    monthlyLimitMinutes: 10_000,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: null,
  },
  // Our own server: no bill, but a 2-core VPS carries about 20–30
  // one-to-one classes at once, so it is capped on people at the same time.
  livekit_self: {
    label: 'LiveKit (own server)',
    monthlyLimitMinutes: null,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: 60,
  },
  // The tutor's own Google Meet link: always free, but it opens outside the
  // site. Last resort.
  meet: {
    label: 'Google Meet link',
    monthlyLimitMinutes: null,
    maxParticipants: ROOM_PEOPLE_CAP,
    maxConcurrentParticipants: null,
  },
};

/** Share of a free allowance the picker may use; the rest is safety margin. */
export const DEFAULT_SAFETY_PERCENT = 80;

/** The env keys each service needs before it can be picked. */
export const PROVIDER_ENV_KEYS: Record<VideoProviderKey, string[]> = {
  p2p: [],
  livekit_cloud: ['LIVEKIT_CLOUD_URL', 'LIVEKIT_CLOUD_API_KEY', 'LIVEKIT_CLOUD_API_SECRET'],
  stream: ['STREAM_API_KEY', 'STREAM_API_SECRET'],
  hms: ['HMS_ACCESS_KEY', 'HMS_APP_SECRET', 'HMS_TEMPLATE_ID'],
  agora: ['AGORA_APP_ID', 'AGORA_APP_CERTIFICATE'],
  daily: ['DAILY_API_KEY'],
  livekit_self: ['LIVEKIT_SELF_URL', 'LIVEKIT_SELF_API_KEY', 'LIVEKIT_SELF_API_SECRET'],
  // Configured per class: the tutor's meetingLink.
  meet: [],
};

/** Has the owner put this service's keys in the backend's .env? */
export const hasKeys = (key: VideoProviderKey, config: ConfigService): boolean =>
  PROVIDER_ENV_KEYS[key].every((name) => !!config.get<string>(name)?.trim());

/** Calendar month in UTC — the providers reset their allowances on the 1st. */
export const monthKey = (at: Date = new Date()): string =>
  at.toISOString().slice(0, 7);
