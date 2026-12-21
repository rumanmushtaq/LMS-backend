import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Model, Types } from 'mongoose';
import { JwtService } from '@nestjs/jwt';
import {
  ClassSession,
  ClassSessionDocument,
  ClassSessionSchema,
  ClassStatus,
} from '../classes/schemas/class.schema';
import {
  VideoProviderSetting,
  VideoProviderSettingSchema,
} from './schemas/video-provider-setting.schema';
import { VideoUsage, VideoUsageSchema } from './schemas/video-usage.schema';
import { ProviderState, VideoService } from './video.service';
import { livekitToken, streamToken, hmsAuthToken } from './video-tokens';
import { monthKey } from './video-providers';

jest.setTimeout(60_000);

/**
 * The owner's rule: classes never cost money. These check that each service
 * stops being picked before its free allowance runs out, that the next one
 * takes over, and that minutes are counted from the room's pings.
 */

let mongod: MongoMemoryServer;
let classModel: Model<ClassSessionDocument>;
let usageModel: Model<any>;
let settingModel: Model<any>;
let env: Record<string, string>;
let service: VideoService;

const TUTOR = new Types.ObjectId();
const NOW = new Date('2026-12-10T10:00:00Z');

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  classModel = mongoose.model(ClassSession.name, ClassSessionSchema as any) as any;
  settingModel = mongoose.model(VideoProviderSetting.name, VideoProviderSettingSchema as any);
  usageModel = mongoose.model(VideoUsage.name, VideoUsageSchema as any);
  await usageModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([classModel.deleteMany({}), usageModel.deleteMany({}), settingModel.deleteMany({})]);
  env = {};
  service = new VideoService(classModel, settingModel, usageModel, {
    get: (k: string) => env[k],
  } as any);
});

const LIVEKIT_CLOUD = {
  LIVEKIT_CLOUD_URL: 'wss://demo.livekit.cloud',
  LIVEKIT_CLOUD_API_KEY: 'APIcloud',
  LIVEKIT_CLOUD_API_SECRET: 'cloud-secret-cloud-secret-cloud-secret',
};
const LIVEKIT_SELF = {
  LIVEKIT_SELF_URL: 'wss://rtc.example.com',
  LIVEKIT_SELF_API_KEY: 'APIself',
  LIVEKIT_SELF_API_SECRET: 'self-secret-self-secret-self-secret-x',
};

/** A class with `students` enrolled, 60 minutes long, starting at NOW. */
const makeClass = (students: number, over: Record<string, any> = {}) =>
  classModel.create({
    tutorId: TUTOR,
    title: 'Algebra',
    description: 'd',
    startTime: NOW,
    endTime: new Date(NOW.getTime() + 60 * 60000),
    status: ClassStatus.SCHEDULED,
    visibility: students > 1 ? 'group' : 'private',
    maxStudents: Math.max(1, students),
    students: Array.from({ length: students }, () => new Types.ObjectId()),
    inviteToken: new Types.ObjectId().toString(),
    ...over,
  });

const state = (over: Partial<ProviderState>): ProviderState => ({
  key: 'livekit_cloud',
  label: 'x',
  enabled: true,
  order: 1,
  monthlyLimitMinutes: 5000,
  maxParticipants: 100,
  maxConcurrentParticipants: null,
  configured: true,
  usedMinutes: 0,
  reservedMinutes: 0,
  activeParticipants: 0,
  percentUsed: 0,
  ...over,
});

describe('choose', () => {
  it('skips a service that would pass 80% of its free limit', () => {
    const providers = [
      state({ key: 'livekit_cloud', usedMinutes: 3900 }), // 3900 + 150 > 4000
      state({ key: 'livekit_self', monthlyLimitMinutes: null, order: 2 }),
    ];
    expect(VideoService.choose(providers, 2, 150)).toBe('livekit_self');
    expect(VideoService.choose(providers, 2, 100)).toBe('livekit_cloud');
  });

  it('counts reserved minutes of classes not yet settled', () => {
    const providers = [state({ usedMinutes: 2000, reservedMinutes: 1900 }), state({ key: 'daily', order: 2, monthlyLimitMinutes: 10000 })];
    expect(VideoService.choose(providers, 2, 150)).toBe('daily');
  });

  it('skips services without keys, turned off, too small, or already full at once', () => {
    const providers = [
      state({ key: 'p2p', monthlyLimitMinutes: null, maxParticipants: 5 }),
      state({ key: 'livekit_cloud', configured: false }),
      state({ key: 'stream', enabled: false }),
      state({ key: 'hms', maxConcurrentParticipants: 10, activeParticipants: 8 }),
      state({ key: 'agora' }),
    ];
    expect(VideoService.choose(providers, 2, 100)).toBe('p2p');
    expect(VideoService.choose(providers, 8, 100)).toBe('agora');
  });

  it('uses the Meet link only when the class has one, and broadcasts when nothing fits', () => {
    const providers = [state({ key: 'meet', monthlyLimitMinutes: null })];
    expect(VideoService.choose(providers, 30, 100)).toBe('broadcast');
    expect(VideoService.choose(providers, 30, 100, { hasMeetLink: true })).toBe('meet');
  });
});

describe('assign', () => {
  it('puts a 1-to-1 class browser to browser, at no cost', async () => {
    const c = await makeClass(1);
    expect(await service.assign(c, NOW)).toBe('p2p');
    const saved = await classModel.findById(c._id).lean();
    expect(saved!.video).toMatchObject({ provider: 'p2p', people: 2 });
  });

  it('moves a group to the next service once LiveKit Cloud is near its free limit', async () => {
    Object.assign(env, LIVEKIT_CLOUD, LIVEKIT_SELF);
    await usageModel.create({ provider: 'livekit_cloud', month: monthKey(NOW), usedMinutes: 3500 });

    // 8 people × (60 + 15) min = 600 reserved: 3500 + 600 > 4000.
    const group = await makeClass(7);
    expect(await service.assign(group, NOW)).toBe('livekit_self');

    // A smaller class still fits under 80%.
    const small = await makeClass(6, { startTime: NOW, endTime: new Date(NOW.getTime() + 30 * 60000) });
    // 7 × 45 = 315 → 3815 ≤ 4000.
    expect(await service.assign(small, NOW)).toBe('livekit_cloud');
  });

  it('keeps the first pick when two people open the room at once', async () => {
    Object.assign(env, LIVEKIT_CLOUD);
    const c = await makeClass(7);
    const [a, b] = await Promise.all([service.assign(c, NOW), service.assign(c, NOW)]);
    expect(a).toBe(b);
  });

  it('falls back to the broadcast when a big group fits no service', async () => {
    const c = await makeClass(30);
    expect(await service.assign(c, NOW)).toBe('broadcast');
  });

  it('respects an admin turning a service off', async () => {
    Object.assign(env, LIVEKIT_CLOUD, LIVEKIT_SELF);
    await service.updateSetting('livekit_cloud', { enabled: false });
    expect(await service.assign(await makeClass(7), NOW)).toBe('livekit_self');
  });

  it('moves a class to the next service when the tutor switches', async () => {
    Object.assign(env, LIVEKIT_CLOUD, LIVEKIT_SELF);
    const c = await makeClass(7);
    expect(await service.assign(c, NOW)).toBe('livekit_cloud');
    const fresh = await classModel.findById(c._id).exec();
    expect(await service.moveToNext(fresh!, NOW)).toBe('livekit_self');
    const saved = await classModel.findById(c._id).lean();
    expect(saved!.video.failed).toEqual(['livekit_cloud']);
  });
});

describe('joinInfo', () => {
  it('hands a signed LiveKit token for the class room', async () => {
    Object.assign(env, LIVEKIT_CLOUD);
    const c = await makeClass(7);
    const join: any = await service.joinInfo(c, { id: TUTOR.toString(), name: 'Tina', isTutor: true });
    expect(join.provider).toBe('livekit_cloud');
    expect(join.url).toBe(LIVEKIT_CLOUD.LIVEKIT_CLOUD_URL);
    const claims: any = new JwtService({}).verify(join.token, { secret: LIVEKIT_CLOUD.LIVEKIT_CLOUD_API_SECRET });
    expect(claims).toMatchObject({ iss: 'APIcloud', sub: TUTOR.toString(), video: { room: `class-${c._id}`, roomJoin: true, roomAdmin: true } });
  });

  it('moves on when a service refuses, so the room still opens', async () => {
    env.DAILY_API_KEY = 'bad';
    Object.assign(env, LIVEKIT_SELF);
    await service.updateSetting('livekit_self', { order: 99 });
    const c = await makeClass(7);
    const realFetch = global.fetch;
    global.fetch = jest.fn(async () => new Response('{"error":"authorization-header-error"}', { status: 401 })) as any;
    try {
      const join: any = await service.joinInfo(c, { id: 's1', name: 'Sam', isTutor: false });
      expect(join.provider).toBe('livekit_self');
    } finally {
      global.fetch = realFetch;
    }
    const saved = await classModel.findById(c._id).lean();
    expect(saved!.video.failed).toContain('daily');
  });
});

describe('ping + settle', () => {
  it('counts one minute per ping per person, not faster than once a minute', async () => {
    Object.assign(env, LIVEKIT_CLOUD);
    const c = await makeClass(7);
    await service.assign(c, NOW);
    const doc = (await classModel.findById(c._id).exec())!;
    const student = (doc.students[0] as any).toString();

    expect(await service.ping(doc, student, 'student', NOW)).toEqual({ opened: true });
    await service.ping(doc, student, 'student', new Date(NOW.getTime() + 20_000)); // too soon
    await service.ping(doc, student, 'student', new Date(NOW.getTime() + 60_000));
    await service.ping(doc, student, 'student', new Date(NOW.getTime() + 120_000));

    const usage: any = await usageModel.findOne({ provider: 'livekit_cloud' }).lean();
    expect(usage!.usedMinutes).toBe(2);
  });

  it('closes visits that stopped pinging and releases reservations of finished classes', async () => {
    Object.assign(env, LIVEKIT_CLOUD);
    const c = await makeClass(7);
    await service.assign(c, NOW);
    const doc = (await classModel.findById(c._id).exec())!;
    await service.ping(doc, TUTOR.toString(), 'tutor', NOW);

    await service.sweep(new Date(NOW.getTime() + 10 * 60000));
    let saved: any = await classModel.findById(c._id).lean();
    expect(saved.roomAttendance[0].leftAt).toEqual(NOW);
    expect(saved.video.settledAt).toBeNull();

    await service.sweep(new Date(NOW.getTime() + 2 * 60 * 60000));
    saved = await classModel.findById(c._id).lean();
    expect(saved.video.settledAt).not.toBeNull();
    expect(saved.video.reservedMinutes).toBe(0);
    const list = await service.providers(NOW);
    expect(list.find((p) => p.key === 'livekit_cloud')!.reservedMinutes).toBe(0);
  });
});

describe('tokens', () => {
  it('signs Stream and 100ms tokens with the right claims', () => {
    const user = { id: 'u1', name: 'Sam', isTutor: false };
    const s: any = new JwtService({}).verify(streamToken('stream-secret', user), { secret: 'stream-secret' });
    expect(s.user_id).toBe('u1');
    const h: any = new JwtService({}).verify(hmsAuthToken('ak', 'hms-secret', 'room1', 'guest', user), { secret: 'hms-secret' });
    expect(h).toMatchObject({ access_key: 'ak', room_id: 'room1', user_id: 'u1', role: 'guest', type: 'app', version: 2 });
    expect(livekitToken('k', 'secret-secret-secret-secret-secret', 'r', user).split('.')).toHaveLength(3);
  });
});
