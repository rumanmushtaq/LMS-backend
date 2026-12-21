import { createHmac } from 'crypto';
import { JwtService } from '@nestjs/jwt';

/**
 * The token a paired TV holds. It is signed with a key derived from the
 * access-token secret, never the secret itself, so a TV token can never pass
 * as a login (the HTTP guard and the socket handshake both verify with the
 * real secret), and a login token can never pass as a TV token.
 */

const jwt = new JwtService({});

const TV_TOKEN_TYPE = 'class-tv';

export interface TvTokenClaims {
  /** The pairing's id. */
  pid: string;
  /** The class it may watch. */
  cid: string;
}

export const tvTokenSecret = (accessSecret: string) =>
  createHmac('sha256', accessSecret).update('class-tv-viewer').digest('hex');

export function signTvToken(
  claims: TvTokenClaims,
  accessSecret: string,
  expiresInSeconds: number,
): string {
  return jwt.sign(
    { typ: TV_TOKEN_TYPE, pid: claims.pid, cid: claims.cid },
    {
      secret: tvTokenSecret(accessSecret),
      expiresIn: Math.max(60, Math.floor(expiresInSeconds)),
    },
  );
}

/** The token's claims, or null for anything that is not a live TV token. */
export function verifyTvToken(
  token: string,
  accessSecret: string,
): TvTokenClaims | null {
  if (!token || !accessSecret) return null;
  try {
    const payload = jwt.verify(token, { secret: tvTokenSecret(accessSecret) });
    if (payload?.typ !== TV_TOKEN_TYPE || !payload.pid || !payload.cid)
      return null;
    return { pid: String(payload.pid), cid: String(payload.cid) };
  } catch {
    return null;
  }
}
