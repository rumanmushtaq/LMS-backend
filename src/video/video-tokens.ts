import { randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { RtcRole, RtcTokenBuilder } from 'agora-token';

/**
 * Join tokens for each hosted video service. Pure functions of their inputs,
 * so each can be tested by decoding what it signs.
 */

const jwt = new JwtService({});

/** A token outlives the longest class with its grace periods. */
export const TOKEN_TTL_SECONDS = 6 * 60 * 60;

export interface RoomUser {
  id: string;
  name: string;
  isTutor: boolean;
  /** A paired TV: receives the class, never sends video, sound or data. */
  viewOnly?: boolean;
}

/** One room per class on every service, so a rejoin lands in the same room. */
export const roomNameFor = (classId: string) => `class-${classId}`;

/** LiveKit (cloud or our own server): an HS256 JWT signed with the API secret. */
export function livekitToken(
  apiKey: string,
  apiSecret: string,
  room: string,
  user: RoomUser,
  now = new Date(),
): string {
  const iat = Math.floor(now.getTime() / 1000);
  return jwt.sign(
    {
      iss: apiKey,
      sub: user.id,
      name: user.name,
      nbf: iat,
      exp: iat + TOKEN_TTL_SECONDS,
      metadata: JSON.stringify({ role: user.viewOnly ? 'tv' : user.isTutor ? 'tutor' : 'student' }),
      video: {
        room,
        roomJoin: true,
        canPublish: !user.viewOnly,
        canSubscribe: true,
        canPublishData: !user.viewOnly,
        roomAdmin: user.isTutor && !user.viewOnly,
        // Others' call layouts show no empty tile for a TV.
        hidden: Boolean(user.viewOnly),
      },
    },
    { secret: apiSecret, algorithm: 'HS256', noTimestamp: true },
  );
}

/** Stream: a user token is a JWT with `user_id`, signed with the API secret. */
export function streamToken(apiSecret: string, user: RoomUser, now = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000);
  return jwt.sign(
    { user_id: user.id, iat, exp: iat + TOKEN_TTL_SECONDS },
    { secret: apiSecret, algorithm: 'HS256', noTimestamp: true },
  );
}

/** 100ms management token: used by the server to create rooms. */
export function hmsManagementToken(accessKey: string, appSecret: string, now = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000);
  return jwt.sign(
    {
      access_key: accessKey,
      type: 'management',
      version: 2,
      iat,
      nbf: iat,
      exp: iat + 10 * 60,
      jti: randomUUID(),
    },
    { secret: appSecret, algorithm: 'HS256', noTimestamp: true },
  );
}

/** 100ms auth token: lets one user join one room with one role. */
export function hmsAuthToken(
  accessKey: string,
  appSecret: string,
  roomId: string,
  role: string,
  user: RoomUser,
  now = new Date(),
): string {
  const iat = Math.floor(now.getTime() / 1000);
  return jwt.sign(
    {
      access_key: accessKey,
      room_id: roomId,
      user_id: user.id,
      role,
      type: 'app',
      version: 2,
      iat,
      nbf: iat,
      exp: iat + TOKEN_TTL_SECONDS,
      jti: randomUUID(),
    },
    { secret: appSecret, algorithm: 'HS256', noTimestamp: true },
  );
}

/** Agora: an RTC token for a string user account in one channel. */
export function agoraToken(
  appId: string,
  appCertificate: string,
  channel: string,
  user: RoomUser,
): string {
  return RtcTokenBuilder.buildTokenWithUserAccount(
    appId,
    appCertificate,
    channel,
    user.id,
    user.viewOnly ? RtcRole.SUBSCRIBER : RtcRole.PUBLISHER,
    TOKEN_TTL_SECONDS,
    TOKEN_TTL_SECONDS,
  );
}
