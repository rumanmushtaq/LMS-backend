import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Model, Types } from 'mongoose';
import { JwtService } from '@nestjs/jwt';
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ClassSession,
  ClassSessionDocument,
  ClassSessionSchema,
  ClassStatus,
} from '../schemas/class.schema';
import {
  ClassTvPairing,
  ClassTvPairingSchema,
} from '../schemas/class-tv-pairing.schema';
import {
  VideoProviderSetting,
  VideoProviderSettingSchema,
} from '../../video/schemas/video-provider-setting.schema';
import {
  VideoUsage,
  VideoUsageSchema,
} from '../../video/schemas/video-usage.schema';
import { VideoService } from '../../video/video.service';
import { monthKey } from '../../video/video-providers';
import { ClassRoomService } from './class-room.service';
import {
  ClassTvService,
  TV_CODE_TTL_MS,
  TV_OWNER_GRACE_MS,
} from './class-tv.service';
import { tvTokenSecret } from '../tv-token';

/**
 * Watch on TV: the pairing code (one use, ten minutes, members only), the
 * view-only token it buys, how the TV follows its person out of the class,
 * and that a TV's minutes count against the video service's free allowance
 * without the TV ever appearing in the attendance.
 */

jest.setTimeout(60_000);

const MIN = 60 * 1000;
const SECRET = 'access-secret-for-tests';
const LIVEKIT = {
  LIVEKIT_CLOUD_URL: 'wss://demo.livekit.cloud',
  LIVEKIT_CLOUD_API_KEY: 'APIcloud',
  LIVEKIT_CLOUD_API_SECRET: 'cloud-secret-cloud-secret-cloud-secret',
};

let mongod: MongoMemoryServer;
let classModel: Model<ClassSessionDocument>;
let pairingModel: Model<any>;
let usageModel: Model<any>;
let settingModel: Model<any>;
let userModel: Model<any>;
let env: Record<string, string>;
let video: VideoService;
let rooms: ClassRoomService;
let tv: ClassTvService;

const TUTOR = new Types.ObjectId().toString();
const STUDENT = new Types.ObjectId().toString();
const STRANGER = new Types.ObjectId().toString();
const START = new Date('2026-12-10T15:00:00Z');
const at = (minutes: number) => new Date(START.getTime() + minutes * MIN);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  classModel = mongoose.model(
    ClassSession.name,
    ClassSessionSchema as any,
  ) as any;
  pairingModel = mongoose.model(
    ClassTvPairing.name,
    ClassTvPairingSchema as any,
  );
  settingModel = mongoose.model(
    VideoProviderSetting.name,
    VideoProviderSettingSchema as any,
  );
  usageModel = mongoose.model(VideoUsage.name, VideoUsageSchema as any);
  userModel = mongoose.model(
    'User',
    new mongoose.Schema({ firstName: String, lastName: String }),
  );
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all(
    (
      [
        classModel,
        pairingModel,
        usageModel,
        settingModel,
        userModel,
      ] as Model<any>[]
    ).map((m) => m.deleteMany({})),
  );
  await userModel.create([
    { _id: TUTOR, firstName: 'Tina', lastName: 'Tutor' },
    { _id: STUDENT, firstName: 'Sam', lastName: 'Student' },
  ]);
  env = { 'jwt.accessSecret': SECRET, ...LIVEKIT };
  const config = { get: (k: string) => env[k] } as any;
  video = new VideoService(classModel, settingModel, usageModel, config);
  rooms = new ClassRoomService(classModel, config, video);
  tv = new ClassTvService(pairingModel, rooms, config, video);
});

/** A one-hour class at START, on `provider`, with the student in the room. */
async function makeClass(
  provider: string | null = 'livekit_cloud',
  over: Record<string, any> = {},
) {
  const doc = await classModel.create({
    tutorId: new Types.ObjectId(TUTOR),
    students: [new Types.ObjectId(STUDENT)],
    title: 'Algebra',
    description: 'd',
    startTime: START,
    endTime: at(60),
    status: ClassStatus.ONGOING,
    inviteToken: new Types.ObjectId().toString(),
    video: provider
      ? { provider, people: 2, reservedMinutes: 150, settledAt: null }
      : undefined,
    roomAttendance: [
      {
        user: new Types.ObjectId(STUDENT),
        role: 'student',
        joinedAt: at(0),
        leftAt: null,
      },
    ],
    ...over,
  });
  return doc._id.toString();
}

const decode = (token: string) => new JwtService({}).decode(token) as any;

describe('the pairing code', () => {
  it('is 6 digits, lasts 10 minutes, for a class member only', async () => {
    const id = await makeClass();
    const { code, expiresAt } = await tv.issueCode(id, STUDENT, at(5));
    expect(code).toMatch(/^\d{6}$/);
    expect(expiresAt.getTime()).toBe(at(5).getTime() + TV_CODE_TTL_MS);

    await expect(tv.issueCode(id, STRANGER, at(5))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('is refused for a class that is not open', async () => {
    const id = await makeClass();
    await expect(tv.issueCode(id, STUDENT, at(-30))).rejects.toThrow(
      'The class room opens 15 minutes before the class starts',
    );
    await expect(tv.issueCode(id, STUDENT, at(95))).rejects.toThrow(
      'This class has ended',
    );
  });

  it('works once', async () => {
    const id = await makeClass();
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    await expect(tv.pair(code, at(6))).resolves.toMatchObject({ classId: id });
    await expect(tv.pair(code, at(6))).rejects.toThrow(BadRequestException);
  });

  it('stops working after 10 minutes', async () => {
    const id = await makeClass();
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    await expect(tv.pair(code, at(15))).rejects.toThrow(
      'That code is wrong or has expired',
    );
  });

  it('stops working when the person asks for a new one', async () => {
    const id = await makeClass();
    const first = await tv.issueCode(id, STUDENT, at(5));
    const second = await tv.issueCode(id, STUDENT, at(6));
    await expect(tv.pair(first.code, at(7))).rejects.toThrow(
      BadRequestException,
    );
    await expect(tv.pair(second.code, at(7))).resolves.toBeDefined();
  });

  it('a wrong code teaches nothing', async () => {
    await makeClass();
    await expect(tv.pair('12345', at(5))).rejects.toThrow(
      'That code is wrong or has expired',
    );
    await expect(tv.pair('000000', at(5))).rejects.toThrow(
      'That code is wrong or has expired',
    );
  });

  it('is kept only as a hash', async () => {
    const id = await makeClass();
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const stored = await pairingModel.findOne({}).lean();
    expect(JSON.stringify(stored)).not.toContain(code);
  });
});

describe('the TV token', () => {
  it('is scoped to the class and can never pass as a login', async () => {
    const id = await makeClass();
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));

    const jwt = new JwtService({});
    expect(() => jwt.verify(token, { secret: SECRET })).toThrow();
    const claims = jwt.verify(token, { secret: tvTokenSecret(SECRET) });
    expect(claims).toMatchObject({ typ: 'class-tv', cid: id });
    expect(claims.sub).toBeUndefined();
    expect(() => tv.verify('not-a-token')).toThrow(UnauthorizedException);
  });

  it('joins LiveKit view-only: no sending, hidden, not the student', async () => {
    const id = await makeClass('livekit_cloud');
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));

    const room = await tv.room(token, at(5));
    expect(room.ownerName).toBe('Sam Student');
    expect(room.video.provider).toBe('livekit_cloud');
    const grant = decode((room.video as any).token);
    expect(grant.sub).toMatch(/^tv-/);
    expect(grant.sub).not.toBe(STUDENT);
    expect(grant.video).toMatchObject({
      room: `class-${id}`,
      roomJoin: true,
      canSubscribe: true,
      canPublish: false,
      canPublishData: false,
      roomAdmin: false,
      hidden: true,
    });
  });

  it('cannot join a Meet class: the TV is told to mirror instead', async () => {
    const id = await makeClass('meet', {
      meetingLink: 'https://meet.google.com/abc-defg-hij',
    });
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));
    expect((await tv.room(token, at(5))).video).toEqual({ provider: 'meet' });
  });
});

describe('the TV follows its person', () => {
  async function pairedTv(provider: string | null = 'livekit_cloud') {
    const id = await makeClass(provider);
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));
    return { id, token };
  }

  it('shows as connected on the phone until Disconnect TV', async () => {
    const { id, token } = await pairedTv();
    expect(await tv.status(id, STUDENT)).toMatchObject({ connected: true });

    await tv.disconnect(id, STUDENT, 'disconnected', at(6));
    expect(await tv.status(id, STUDENT)).toMatchObject({ connected: false });
    expect(await tv.presence(token, at(7))).toEqual({
      state: 'ended',
      reason: 'disconnected',
    });
  });

  it('a second TV takes over from the first', async () => {
    const { id, token: first } = await pairedTv();
    const { code } = await tv.issueCode(id, STUDENT, at(6));
    const { token: second } = await tv.pair(code, at(6));
    expect(await tv.presence(first, at(7))).toMatchObject({ state: 'ended' });
    expect(await tv.presence(second, at(7))).toMatchObject({ state: 'live' });
  });

  it('ends when the person leaves the room', async () => {
    const { id, token } = await pairedTv();
    const ended: string[] = [];
    tv.onEnded((e) => ended.push(e.reason));
    await rooms.leaveHosted(id, STUDENT, at(10));
    expect(await tv.presence(token, at(10))).toEqual({
      state: 'ended',
      reason: 'owner-left',
    });
    expect(ended).toEqual(['owner-left']);
  });

  it('waits out a dropped connection, then ends', async () => {
    const { id, token } = await pairedTv();
    await classModel.updateOne(
      { _id: id },
      { $set: { 'roomAttendance.0.leftAt': at(10) } },
    );
    expect(
      await tv.presence(
        token,
        new Date(at(10).getTime() + TV_OWNER_GRACE_MS - 1000),
      ),
    ).toMatchObject({
      state: 'live',
    });
    expect(await tv.presence(token, at(12))).toEqual({
      state: 'ended',
      reason: 'owner-left',
    });
  });

  it('ends with the class', async () => {
    const { id, token } = await pairedTv();
    await rooms.endClass(id, TUTOR, at(50));
    expect(await tv.presence(token, at(50))).toEqual({
      state: 'ended',
      reason: 'class-ended',
    });
    await expect(tv.room(token, at(50))).rejects.toThrow(
      'The class has ended.',
    );
  });

  it('ends when the TV leaves', async () => {
    const { id, token } = await pairedTv();
    await tv.leave(token, at(8));
    expect(await tv.status(id, STUDENT)).toMatchObject({ connected: false });
  });
});

describe('minutes and attendance', () => {
  it('counts the TV as one more person on a hosted service, one minute a minute', async () => {
    const id = await makeClass('livekit_cloud');
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));

    const cls = await classModel.findById(id).lean();
    expect(cls!.video!.people).toBe(3);
    expect(cls!.video!.reservedMinutes).toBe(150 + 55 + 15);

    // Pings every 30 s: 0 s, 30 s, 60 s, 90 s, 120 s → minutes at 0, 60, 120 s.
    for (let s = 0; s <= 120; s += 30) {
      await tv.presence(token, new Date(at(5).getTime() + s * 1000));
    }
    const usage: any = await usageModel
      .findOne({ provider: 'livekit_cloud', month: monthKey(at(5)) })
      .lean();
    expect(usage?.usedMinutes).toBe(3);
  });

  it('counts nothing browser to browser (nothing is carried)', async () => {
    const id = await makeClass('p2p');
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));
    await tv.presence(token, at(5));
    await tv.presence(token, at(7));
    expect(await usageModel.countDocuments({})).toBe(0);
  });

  it('never puts the TV in the attendance', async () => {
    const id = await makeClass('livekit_cloud');
    const { code } = await tv.issueCode(id, STUDENT, at(5));
    const { token } = await tv.pair(code, at(5));
    await tv.room(token, at(5));
    await tv.presence(token, at(6));

    const cls = await classModel.findById(id).lean();
    expect(cls!.roomAttendance).toHaveLength(1);
    expect(cls!.roomAttendance[0].user.toString()).toBe(STUDENT);
  });
});
