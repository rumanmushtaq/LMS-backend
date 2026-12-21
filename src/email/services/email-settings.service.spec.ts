import { EmailSettingsService } from './email-settings.service';
import { EMAIL_SETTINGS_DEFAULTS } from '../schemas/email-settings.schema';

const lean = (value: any) => ({ lean: () => Promise.resolve(value) });

describe('EmailSettingsService', () => {
  it('treats a missing settings document as every switch off', async () => {
    const model: any = { findOne: jest.fn().mockReturnValue(lean(null)) };
    const service = new EmailSettingsService(model);
    await expect(service.get()).resolves.toEqual(EMAIL_SETTINGS_DEFAULTS);
    expect(
      Object.values(EMAIL_SETTINGS_DEFAULTS).every((v) => v === false),
    ).toBe(true);
  });

  it('treats a failed read as every switch off', async () => {
    const model: any = {
      findOne: jest
        .fn()
        .mockReturnValue({ lean: () => Promise.reject(new Error('db down')) }),
    };
    const service = new EmailSettingsService(model);
    await expect(service.get()).resolves.toEqual(EMAIL_SETTINGS_DEFAULTS);
  });

  it('returns only the known switches, as booleans', async () => {
    const model: any = {
      findOne: jest.fn().mockReturnValue(
        lean({
          key: 'default',
          reminder5Student: true,
          classApprovedTutor: 'yes',
          _id: 'x',
        }),
      ),
    };
    const service = new EmailSettingsService(model);
    await expect(service.get()).resolves.toEqual({
      ...EMAIL_SETTINGS_DEFAULTS,
      reminder5Student: true,
    });
  });

  it('updates only the switches sent, upserting the single document', async () => {
    const findOneAndUpdate = jest
      .fn()
      .mockReturnValue(
        lean({ ...EMAIL_SETTINGS_DEFAULTS, reminder30Tutor: true }),
      );
    const service = new EmailSettingsService({ findOneAndUpdate } as any);

    const res = await service.update({ reminder30Tutor: true });

    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { key: 'default' },
      { $set: { reminder30Tutor: true }, $setOnInsert: { key: 'default' } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    expect(res.reminder30Tutor).toBe(true);
  });
});
