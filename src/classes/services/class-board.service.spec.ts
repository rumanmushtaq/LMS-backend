import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Model, Types } from 'mongoose';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  ClassSession,
  ClassSessionDocument,
  ClassSessionSchema,
  ClassStatus,
} from '../schemas/class.schema';
import { BoardElement, ClassBoardService } from './class-board.service';
import { ClassBoardGateway } from '../class-board.gateway';
import {
  BOARD_MAX_ELEMENT_BYTES,
  BOARD_SAVE_EVERY_MS,
} from '../classes.constants';

/**
 * The class whiteboard: who may open it, who may draw, how two copies of a
 * shape are merged, and that the drawing is saved with the class. Saving is
 * MongoDB behaviour (a nested `$set` on a field hidden from normal queries),
 * so it runs against a real (in-memory) database.
 */

jest.setTimeout(60_000);

const MIN = 60 * 1000;

let mongod: MongoMemoryServer;
let model: Model<ClassSessionDocument>;
let service: ClassBoardService;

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
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await model.deleteMany({});
  service = new ClassBoardService(model);
});

afterEach(async () => {
  // Clears any pending save timer.
  await service.onModuleDestroy();
});

/** A one-hour class that started `startedMinutesAgo` minutes ago. */
async function makeClass(
  startedMinutesAgo = 10,
  status: ClassStatus = ClassStatus.ONGOING,
): Promise<string> {
  const start = new Date(Date.now() - startedMinutesAgo * MIN);
  const doc = await model.create({
    tutorId: new Types.ObjectId(TUTOR),
    requestedBy: new Types.ObjectId(STUDENT),
    students: [new Types.ObjectId(STUDENT)],
    title: 'Algebra 1',
    description: 'Lesson',
    startTime: start,
    endTime: new Date(start.getTime() + 60 * MIN),
    status,
  });
  return doc._id.toString();
}

const shape = (
  id: string,
  version = 1,
  extra: Partial<BoardElement> = {},
): BoardElement => ({
  id,
  type: 'rectangle',
  version,
  versionNonce: 100,
  isDeleted: false,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  ...extra,
});

/** The board as saved on the class document. */
async function savedBoard(classId: string) {
  const doc = await model.findById(classId).select('+board').lean<any>();
  return {
    elements: JSON.parse(doc.board?.elements ?? '[]') as BoardElement[],
    studentsCanDraw: doc.board?.studentsCanDraw,
    boardSavedAt: doc.boardSavedAt as Date | null,
  };
}

describe('ClassBoardService.isNewer — merging two copies of a shape', () => {
  it('a higher version wins, a lower one does not', () => {
    expect(ClassBoardService.isNewer(shape('a', 3), shape('a', 2))).toBe(true);
    expect(ClassBoardService.isNewer(shape('a', 2), shape('a', 3))).toBe(false);
  });

  it('a shape the board does not have yet is always taken', () => {
    expect(ClassBoardService.isNewer(shape('a', 1))).toBe(true);
  });

  it('on the same version, the lower nonce wins (same rule as Excalidraw)', () => {
    const low = shape('a', 2, { versionNonce: 5 });
    const high = shape('a', 2, { versionNonce: 9 });
    expect(ClassBoardService.isNewer(low, high)).toBe(true);
    expect(ClassBoardService.isNewer(high, low)).toBe(false);
    expect(ClassBoardService.isNewer(low, low)).toBe(false);
  });
});

describe('ClassBoardService.sanitize — what a board update may carry', () => {
  it('refuses anything but a list', () => {
    expect(() => ClassBoardService.sanitize({ id: 'a' })).toThrow(
      BadRequestException,
    );
    expect(() => ClassBoardService.sanitize(null)).toThrow(BadRequestException);
  });

  it('drops malformed shapes and pictures or embedded pages', () => {
    const kept = ClassBoardService.sanitize([
      shape('ok'),
      shape('pic', 1, { type: 'image' }),
      shape('web', 1, { type: 'embeddable' }),
      shape('frame', 1, { type: 'iframe' }),
      { id: 'no-version', type: 'line' },
      { id: 'bad-version', type: 'line', version: 1.5 },
      { id: 'x'.repeat(101), type: 'line', version: 1 },
      { id: 'no-type', version: 1 },
      'text',
      null,
      [],
    ]);
    expect(kept.map((e) => e.id)).toEqual(['ok']);
  });
});

describe('ClassBoardService.join — who may open the live board', () => {
  it('tutor can draw; a student only watches until allowed', async () => {
    const classId = await makeClass();
    const tutor = await service.join(classId, TUTOR);
    const student = await service.join(classId, STUDENT);
    expect(tutor).toMatchObject({
      role: 'tutor',
      canDraw: true,
      studentsCanDraw: false,
    });
    expect(student).toMatchObject({
      role: 'student',
      canDraw: false,
      studentsCanDraw: false,
    });
  });

  it('refuses someone who is not in the class', async () => {
    const classId = await makeClass();
    await expect(service.join(classId, STRANGER)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('follows the class room times: not before it opens, not after it ends', async () => {
    const early = await makeClass(-60, ClassStatus.SCHEDULED);
    await expect(service.join(early, TUTOR)).rejects.toThrow(
      'The class room opens 15 minutes before the class starts',
    );
    const done = await makeClass(10, ClassStatus.COMPLETED);
    await expect(service.join(done, STUDENT)).rejects.toThrow(
      'This class has ended',
    );
  });

  it('rejects a bad class id', async () => {
    await expect(service.join('nope', TUTOR)).rejects.toThrow(
      'Class not found',
    );
  });
});

describe('ClassBoardService.update — who may draw', () => {
  it('the tutor always draws', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    const { accepted } = service.update(classId, 'tutor', [shape('a')]);
    expect(accepted.map((e) => e.id)).toEqual(['a']);
  });

  it('a student cannot draw until the tutor allows it, and not after', async () => {
    const classId = await makeClass();
    await service.join(classId, STUDENT);
    expect(() => service.update(classId, 'student', [shape('s')])).toThrow(
      ForbiddenException,
    );

    await service.setStudentsCanDraw(classId, 'tutor', true);
    expect(
      service.update(classId, 'student', [shape('s')]).accepted,
    ).toHaveLength(1);

    await service.setStudentsCanDraw(classId, 'tutor', false);
    expect(() => service.update(classId, 'student', [shape('s', 2)])).toThrow(
      'Only the tutor can draw on the board right now',
    );
  });

  it('only the tutor can change who draws', async () => {
    const classId = await makeClass();
    await service.join(classId, STUDENT);
    await expect(
      service.setStudentsCanDraw(classId, 'student', true),
    ).rejects.toThrow(ForbiddenException);
  });

  it('a newly allowed student sees canDraw on their next join', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    await service.setStudentsCanDraw(classId, 'tutor', true);
    expect(await service.join(classId, STUDENT)).toMatchObject({
      canDraw: true,
    });
  });

  it('cannot draw without opening the board first', async () => {
    const classId = await makeClass();
    expect(() => service.update(classId, 'tutor', [shape('a')])).toThrow(
      'Open the board first',
    );
  });

  it('passes on only shapes newer than the board has', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a', 3), shape('b', 1)]);
    const { accepted } = service.update(classId, 'tutor', [
      shape('a', 2), // older: ignored
      shape('b', 1), // same copy: nothing new
      shape('c', 1), // new
    ]);
    expect(accepted.map((e) => e.id)).toEqual(['c']);
  });

  it('turns away a shape that is too big', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    const huge = shape('huge', 1, {
      text: 'x'.repeat(BOARD_MAX_ELEMENT_BYTES),
    });
    expect(service.update(classId, 'tutor', [huge, shape('ok')])).toMatchObject(
      {
        rejected: 1,
        accepted: [expect.objectContaining({ id: 'ok' })],
      },
    );
  });

  it('nobody draws after the tutor ends the class', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a')]);
    await service.close(classId);
    expect(() => service.update(classId, 'tutor', [shape('b')])).toThrow(
      'This class has ended',
    );
    // Closing saves what was drawn.
    expect((await savedBoard(classId)).elements.map((e) => e.id)).toEqual([
      'a',
    ]);
  });
});

describe('ClassBoardService — saved with the class', () => {
  it('saves a couple of seconds after a change, without waiting for anyone to leave', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a')]);
    expect((await savedBoard(classId)).elements).toEqual([]);

    await new Promise((r) => setTimeout(r, BOARD_SAVE_EVERY_MS + 500));
    const saved = await savedBoard(classId);
    expect(saved.elements.map((e) => e.id)).toEqual(['a']);
    expect(saved.boardSavedAt).toBeInstanceOf(Date);
  });

  it('a rejoin after everyone left loads the drawing and the draw setting', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a', 4), shape('b')]);
    await service.setStudentsCanDraw(classId, 'tutor', true);
    await service.release(classId);

    // A fresh service has nothing in memory, like after a server restart.
    const restarted = new ClassBoardService(model);
    const back = await restarted.join(classId, STUDENT);
    expect(back.canDraw).toBe(true);
    expect(back.elements).toEqual([shape('a', 4), shape('b')]);
    await restarted.onModuleDestroy();
  });

  it('keeps deleted shapes, so a stale copy cannot bring them back', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a', 1)]);
    service.update(classId, 'tutor', [shape('a', 2, { isDeleted: true })]);
    await service.release(classId);

    const saved = await savedBoard(classId);
    expect(saved.elements).toEqual([shape('a', 2, { isDeleted: true })]);
    // Nothing visible on it: class lists do not offer "Open board".
    expect(saved.boardSavedAt).toBeNull();

    await service.join(classId, TUTOR);
    expect(service.update(classId, 'tutor', [shape('a', 1)]).accepted).toEqual(
      [],
    );
  });

  it('the drawing is left out of ordinary class queries', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a')]);
    await service.release(classId);

    const plain = await model.findById(classId).lean<any>();
    expect(plain.board).toBeUndefined();
    expect(plain.boardSavedAt).toBeInstanceOf(Date);
  });
});

describe('ClassBoardService.read — the board after the class', () => {
  it('tutor, students and admins can read it once the class is completed', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('a')]);
    await service.release(classId);
    await model.updateOne({ _id: classId }, { status: ClassStatus.COMPLETED });

    for (const [user, admin] of [
      [STUDENT, false],
      [TUTOR, false],
      [STRANGER, true],
    ] as const) {
      const board = await service.read(classId, user, admin);
      expect(board).toMatchObject({ classId, title: 'Algebra 1' });
      expect(board.elements.map((e) => e.id)).toEqual(['a']);
    }
  });

  it('refuses someone outside the class', async () => {
    const classId = await makeClass();
    await expect(service.read(classId, STRANGER)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('during the class it shows the live drawing, not the last save', async () => {
    const classId = await makeClass();
    await service.join(classId, TUTOR);
    service.update(classId, 'tutor', [shape('live')]);
    const board = await service.read(classId, STUDENT);
    expect(board.elements.map((e) => e.id)).toEqual(['live']);
  });
});

describe('ClassBoardGateway — socket messages', () => {
  /** A socket stand-in: its own data and the rooms it is in. */
  const socket = (userId?: string) => {
    const emitted: unknown[] = [];
    return {
      data: { userId } as Record<string, any>,
      rooms: new Set<string>(),
      emitted,
      join(room: string) {
        this.rooms.add(room);
      },
      leave(room: string) {
        this.rooms.delete(room);
      },
      to: () => ({ emit: (...args: unknown[]) => emitted.push(args) }),
    };
  };

  let gateway: ClassBoardGateway;
  beforeEach(() => {
    gateway = new ClassBoardGateway(service);
    gateway.server = {
      in: () => ({ fetchSockets: async () => [] }),
      to: () => ({ emit: () => undefined }),
    } as any;
  });

  it('refuses a connection without a user, and a stranger', async () => {
    const classId = await makeClass();
    expect(await gateway.join(socket() as any, { classId })).toEqual({
      ok: false,
      error: 'Unauthorized',
    });
    expect(await gateway.join(socket(STRANGER) as any, { classId })).toEqual({
      ok: false,
      error: 'You are not part of this class',
    });
  });

  it('a student update is refused until allowed; the tutor’s is passed on', async () => {
    const classId = await makeClass();
    const tutor = socket(TUTOR);
    const student = socket(STUDENT);
    await gateway.join(tutor as any, { classId });
    await gateway.join(student as any, { classId });

    expect(gateway.update(student as any, { elements: [shape('s')] })).toEqual({
      ok: false,
      error: 'Only the tutor can draw on the board right now',
    });
    expect(student.emitted).toEqual([]);

    expect(gateway.update(tutor as any, { elements: [shape('t')] })).toEqual({
      ok: true,
    });
    expect(tutor.emitted).toEqual([
      ['board:update', { elements: [shape('t')] }],
    ]);

    expect(await gateway.allow(student as any, { allow: true })).toMatchObject({
      ok: false,
    });
    expect(await gateway.allow(tutor as any, { allow: true })).toEqual({
      ok: true,
      studentsCanDraw: true,
    });
    expect(gateway.update(student as any, { elements: [shape('s')] })).toEqual({
      ok: true,
    });
  });

  it('an update before joining is refused', () => {
    expect(gateway.update(socket(TUTOR) as any, { elements: [] })).toEqual({
      ok: false,
      error: 'Open the board first',
    });
  });
});
