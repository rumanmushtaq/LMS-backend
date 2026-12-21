import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  EMAIL_SETTINGS_DEFAULTS,
  EMAIL_SETTINGS_KEY,
  EMAIL_SETTING_FIELDS,
  EmailSettings,
  EmailSettingsDocument,
  EmailSettingsValues,
} from '../schemas/email-settings.schema';
import { UpdateEmailSettingsDto } from '../dto/update-email-settings.dto';

/**
 * Reads and writes the admin's optional-email switches.
 *
 * Read on every send rather than cached, so a switch an admin flips takes
 * effect on the very next email, on every API instance. The reminder sweep
 * reads it once a minute, which is negligible load.
 */
@Injectable()
export class EmailSettingsService {
  private readonly logger = new Logger(EmailSettingsService.name);

  constructor(
    @InjectModel(EmailSettings.name)
    private readonly model: Model<EmailSettingsDocument>,
  ) {}

  /**
   * The current switches. A missing document, or a failed read, means every
   * switch is off: when in doubt, send nothing.
   */
  async get(): Promise<EmailSettingsValues> {
    try {
      const doc = await this.model.findOne({ key: EMAIL_SETTINGS_KEY }).lean();
      return pick(doc);
    } catch (error) {
      this.logger.error(`Could not read email settings: ${error.message}`);
      return { ...EMAIL_SETTINGS_DEFAULTS };
    }
  }

  async update(dto: UpdateEmailSettingsDto): Promise<EmailSettingsValues> {
    const $set: Partial<EmailSettingsValues> = {};
    for (const field of EMAIL_SETTING_FIELDS) {
      if (typeof dto[field] === 'boolean') $set[field] = dto[field];
    }
    const doc = await this.model
      .findOneAndUpdate(
        { key: EMAIL_SETTINGS_KEY },
        { $set, $setOnInsert: { key: EMAIL_SETTINGS_KEY } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )
      .lean();
    return pick(doc);
  }
}

function pick(doc: Partial<EmailSettingsValues> | null): EmailSettingsValues {
  const out = { ...EMAIL_SETTINGS_DEFAULTS };
  if (!doc) return out;
  for (const field of EMAIL_SETTING_FIELDS) {
    out[field] = doc[field] === true;
  }
  return out;
}
