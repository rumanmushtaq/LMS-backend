import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/** The single settings document is stored under this key. */
export const EMAIL_SETTINGS_KEY = 'default';

/**
 * Which optional emails the platform sends, switched on and off by an admin.
 *
 * Every switch defaults to OFF: nothing here is sent until an admin turns it
 * on. Account emails (verification, password reset, 2FA, welcome, account
 * status) are not optional and are not controlled from here.
 */
@Schema({ timestamps: true, collection: 'emailsettings' })
export class EmailSettings {
  @Prop({
    type: String,
    required: true,
    unique: true,
    default: EMAIL_SETTINGS_KEY,
  })
  key: string;

  /** Email the tutor when they approve a class request. */
  @Prop({ type: Boolean, default: false })
  classApprovedTutor: boolean;

  /** Email the student when their class request is approved. */
  @Prop({ type: Boolean, default: false })
  classApprovedStudent: boolean;

  /** Remind the tutor 30 minutes before a class starts. */
  @Prop({ type: Boolean, default: false })
  reminder30Tutor: boolean;

  /** Remind enrolled students 30 minutes before a class starts. */
  @Prop({ type: Boolean, default: false })
  reminder30Student: boolean;

  /** Remind enrolled students 5 minutes before a class starts. */
  @Prop({ type: Boolean, default: false })
  reminder5Student: boolean;
}

export type EmailSettingsDocument = HydratedDocument<EmailSettings>;
export const EmailSettingsSchema = SchemaFactory.createForClass(EmailSettings);

/** The switches an admin can change, in the order the admin UI lists them. */
export const EMAIL_SETTING_FIELDS = [
  'classApprovedTutor',
  'classApprovedStudent',
  'reminder30Tutor',
  'reminder30Student',
  'reminder5Student',
] as const;

export type EmailSettingField = (typeof EMAIL_SETTING_FIELDS)[number];
export type EmailSettingsValues = Record<EmailSettingField, boolean>;

export const EMAIL_SETTINGS_DEFAULTS: EmailSettingsValues = {
  classApprovedTutor: false,
  classApprovedStudent: false,
  reminder30Tutor: false,
  reminder30Student: false,
  reminder5Student: false,
};
