import { createHmac } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Model, Types } from 'mongoose';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  ClassSession,
  ClassSessionDocument,
  ClassSessionSchema,
  ClassStatus,
} from '../schemas/class.schema';
import { ClassRoomService } from './class-room.service';

/**
 * Who may enter the two-way class room and when, plus the attendance record
 * it keeps. The status flips and the positional array updates are MongoDB
 * behaviour, so they run against a real (in-memory) database.
 */

jest.setTimeout(60_000);

const MIN = 60 * 1000;

let mongod: MongoMemoryServer;
let model: Model<ClassSessionDocument>;
let userModel: Model<any>;
let env: Record<string, string | undefined>;
let service: ClassRoomService;

const TUTOR = new Types.ObjectId().toString();
const STUDENT = new Types.ObjectId().toString();
const STRANGER = new Types.ObjectId().toString();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  model = mongoose.model(
    ClassSession.name,
    ClassSessionSchema as any,
  ) as unknown as Model<ClassSessionDocument>;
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
  await model.deleteMany({});
  await userModel.deleteMany({});
  await userModel.create([
    { _id: TUTOR, firstName: 'Tina', lastName: 'Tutor' },
    { _id: STUDENT, firstName: 'Sam', lastName: 'Student' },
  ]);
  env = {};
  service = new ClassRoomService(model, { get: (k: string) => env[k] } as any);
});

/** A one-hour class starting at `start`. */
async function makeClass(
  start: Date,
  status: ClassStatus = ClassStatus.SCHEDULED,
): Promise<string> {
  const doc = await model.create({
    tutorId: new Types.ObjectId(TUTOR),
    requestedBy: new Types.ObjectId(STUDENT),
    students: [new Types.ObjectId(STUDENT)],
    title: 'Spanish 1',
    description: 'Lesson',
    startTime: start,
    endTime: new Date(start.getTime() + 60 * MIN),
    status,
  });
  return doc._id.toString();
}

const START = new Date('2026-12-01T15:00:00Z');
const at = (minutesFromStart: number) =>
  new Date(START.getTime() + minutesFromStart * MIN);

describe('ClassRoomService.roleFor — who may enter, and when', () => {
  const cls = {
    tutorId: TUTOR as any,
    students: [STUDENT as any],
    status: ClassStatus.SCHEDULED,
    startTime: START,
    endTime: at(60),
  };

  it('tutor and enrolled student get their roles inside the window', () => {
    expect(ClassRoomService.roleFor(cls, TUTOR, at(0))).toBe('tutor');
    expect(ClassRoomService.roleFor(cls, STUDENT, at(30))).toBe('student');
  });

  it('refuses anyone not in the class', () => {
    expect(() => ClassRoomService.roleFor(cls, STRANGER, at(0))).toThrow(
      ForbiddenException,
    );
  });

  it('opens 15 minutes before the start, not earlier', () => {
    expect(() => ClassRoomService.roleFor(cls, STUDENT, at(-16))).toThrow(
      'The class room opens 15 minutes before the class starts',
    );
    expect(ClassRoomService.roleFor(cls, STUDENT, at(-15))).toBe('student');
  });

  it('stays open 30 minutes after the end, then closes', () => {
    expect(ClassRoomService.roleFor(cls, TUTOR, at(90))).toBe('tutor');
    expect(() => ClassRoomService.roleFor(cls, TUTOR, at(91))).toThrow(
      'This class has ended',
    );
  });

  it.each([
    [ClassStatus.PENDING_APPROVAL, 'This class is not scheduled'],
    [ClassStatus.CANCELLED, 'This class is not scheduled'],
    [ClassStatus.MISSED, 'This class is not scheduled'],
    [ClassStatus.COMPLETED, 'This class has ended'],
  ])('a %s class cannot be entered', (status, message) => {
    expect(() =>
      ClassRoomService.roleFor({ ...cls, status }, TUTOR, at(0)),
    ).toThrow(new BadRequestException(message));
  });

  it('an ONGOING class can be re-entered', () => {
    expect(
      ClassRoomService.roleFor(
        { ...cls, status: ClassStatus.ONGOING },
        STUDENT,
        at(10),
      ),
    ).toBe('student');
  });
});

describe('getRoomInfo', () => {
  it('returns names, role and STUN only when no TURN is configured', async () => {
    const id = await makeClass(START);
    const info = await service.getRoomInfo(id, STUDENT, at(0));

    expect(info.role).toBe('student');
    expect(info.tutor).toEqual({ id: TUTOR, name: 'Tina Tutor' });
    expect(info.students).toEqual([{ id: STUDENT, name: 'Sam Student' }]);
    expect(info.iceServers).toHaveLength(1);
    expect(info.iceServers[0].urls[0]).toMatch(/^stun:/);
  });

  it('adds the TURN relay when configured', async () => {
    env.TURN_URLS = 'turn:relay.example:80, turns:relay.example:443';
    env.TURN_USERNAME = 'u';
    env.TURN_CREDENTIAL = 'c';
    const id = await makeClass(START);
    const info = await service.getRoomInfo(id, TUTOR, at(0));

    expect(info.iceServers[1]).toEqual({
      urls: ['turn:relay.example:80', 'turns:relay.example:443'],
      username: 'u',
      credential: 'c',
    });
  });

  it('hands each person a short-lived TURN password when TURN_SECRET is set', async () => {
    env.TURN_URLS = 'turn:72.62.162.217:3478';
    env.TURN_SECRET = 'shared-secret';
    const id = await makeClass(START);
    const now = at(0);
    const info = await service.getRoomInfo(id, STUDENT, now);

    const turn = info.iceServers[1];
    const expires = Math.floor(now.getTime() / 1000) + 6 * 60 * 60;
    expect(turn.username).toBe(`${expires}:${STUDENT}`);
    // coturn checks base64(HMAC-SHA1(secret, username)).
    expect(turn.credential).toBe(
      createHmac('sha1', 'shared-secret').update(turn.username!).digest('base64'),
    );
    delete env.TURN_SECRET;
  });

  it('404s on a malformed or unknown id instead of a cast error', async () => {
    await expect(service.getRoomInfo('nope', TUTOR)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.getRoomInfo(new Types.ObjectId().toString(), TUTOR),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('attendance and class status', () => {
  it("the tutor's first join starts the class; a student's does not", async () => {
    const id = await makeClass(START);

    await service.recordJoin(id, STUDENT, 'student', at(-5));
    expect((await model.findById(id).lean())!.status).toBe(
      ClassStatus.SCHEDULED,
    );

    await service.recordJoin(id, TUTOR, 'tutor', at(-2));
    const doc = (await model.findById(id).lean())!;
    expect(doc.status).toBe(ClassStatus.ONGOING);
    expect(doc.roomStartedAt).toEqual(at(-2));
  });

  it('a tutor re-joining keeps the original start time', async () => {
    const id = await makeClass(START);
    await service.recordJoin(id, TUTOR, 'tutor', at(0));
    await service.recordJoin(id, TUTOR, 'tutor', at(20));

    const doc = (await model.findById(id).lean())!;
    expect(doc.roomStartedAt).toEqual(at(0));
    expect(doc.roomAttendance).toHaveLength(2);
  });

  it('leave closes only the open visit of that user', async () => {
    const id = await makeClass(START);
    await service.recordJoin(id, STUDENT, 'student', at(0));
    await service.recordLeave(id, STUDENT, at(10));
    await service.recordJoin(id, STUDENT, 'student', at(12));
    await service.recordJoin(id, TUTOR, 'tutor', at(1));
    await service.recordLeave(id, STUDENT, at(40));

    const visits = (await model.findById(id).lean())!.roomAttendance.map(
      (v: any) => [v.user.toString(), v.joinedAt, v.leftAt],
    );
    expect(visits).toEqual([
      [STUDENT, at(0), at(10)],
      [STUDENT, at(12), at(40)],
      [TUTOR, at(1), null],
    ]);
  });

  it('only the tutor can end the class; ending completes it and closes visits', async () => {
    const id = await makeClass(START);
    await service.recordJoin(id, TUTOR, 'tutor', at(0));
    await service.recordJoin(id, STUDENT, 'student', at(1));

    await expect(service.endClass(id, STUDENT, at(50))).rejects.toThrow(
      'Only the tutor can end the class',
    );

    await service.endClass(id, TUTOR, at(55));
    const doc = (await model.findById(id).lean())!;
    expect(doc.status).toBe(ClassStatus.COMPLETED);
    expect(doc.roomEndedAt).toEqual(at(55));
    expect(doc.roomAttendance.every((v: any) => v.leftAt?.getTime() === at(55).getTime())).toBe(true);

    // The room is closed now.
    await expect(service.getRoomInfo(id, STUDENT, at(56))).rejects.toThrow(
      'This class has ended',
    );
  });
});
