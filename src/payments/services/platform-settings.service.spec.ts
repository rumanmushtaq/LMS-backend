import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Model, Types } from 'mongoose';
import {
  PlatformSettings,
  PlatformSettingsDocument,
  PlatformSettingsSchema,
} from '../schemas/platform-settings.schema';
import { PlatformSettingsService } from './platform-settings.service';

/**
 * The "free classes for testing" switch decides whether students pay, so its
 * default and its reading of old data are checked against a real database.
 */

let mongod: MongoMemoryServer;
let model: Model<PlatformSettingsDocument>;
let service: PlatformSettingsService;
const ADMIN = new Types.ObjectId().toString();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  model = mongoose.model(
    PlatformSettings.name,
    PlatformSettingsSchema,
  ) as unknown as Model<PlatformSettingsDocument>;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await model.deleteMany({});
  service = new PlatformSettingsService(model);
});

describe('free classes for testing', () => {
  it('is OFF on a fresh install, so students pay', async () => {
    expect(await service.freeClassesForTesting()).toBe(false);
    expect((await service.get()).freeClassesForTesting).toBe(false);
  });

  it('reads as OFF for settings saved before the switch existed', async () => {
    await model.collection.insertOne({
      key: 'default',
      commissions: [],
      defaultCommissionPercent: 15,
      currency: 'USD',
      enabledProviders: ['stripe'],
    });

    expect(await service.freeClassesForTesting()).toBe(false);
  });

  it('the admin can turn it on and off again', async () => {
    await service.update({ freeClassesForTesting: true }, ADMIN);
    expect(await service.freeClassesForTesting()).toBe(true);

    await service.update({ freeClassesForTesting: false }, ADMIN);
    expect(await service.freeClassesForTesting()).toBe(false);
  });

  it('saving commission rates leaves the switch as it was', async () => {
    await service.update({ freeClassesForTesting: true }, ADMIN);
    await service.update({ defaultCommissionPercent: 20 }, ADMIN);

    expect(await service.freeClassesForTesting()).toBe(true);
    expect((await service.get()).defaultCommissionPercent).toBe(20);
  });
});
