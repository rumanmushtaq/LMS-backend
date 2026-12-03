import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Model, Types } from 'mongoose';
import {
  ClassSession,
  ClassSessionDocument,
  ClassSessionSchema,
  ClassStatus,
} from './class.schema';

jest.setTimeout(60_000);

/**
 * Only group classes have an invite token, and it is unique. Private
 * classes have none — and any number of them must save side by side.
 */

let mongod: MongoMemoryServer;
let model: Model<ClassSessionDocument>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  model = mongoose.model(ClassSession.name, ClassSessionSchema as any) as any;
  await model.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

const make = (over: Record<string, any> = {}) =>
  model.create({
    tutorId: new Types.ObjectId(),
    title: 'Class',
    description: 'd',
    startTime: new Date(),
    endTime: new Date(Date.now() + 3600_000),
    status: ClassStatus.PENDING_APPROVAL,
    ...over,
  });

it('saves many private classes (no invite token)', async () => {
  await make();
  await make();
  await expect(make()).resolves.toBeDefined();
  const saved: any = await model.findOne().lean();
  expect(saved.inviteToken).toBeUndefined();
});

it('still refuses two group classes with the same invite token', async () => {
  await make({ visibility: 'group', inviteToken: 'abc' });
  await expect(make({ visibility: 'group', inviteToken: 'abc' })).rejects.toThrow(/duplicate key/);
});
