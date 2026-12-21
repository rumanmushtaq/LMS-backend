import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/** An admin's change to the optional-email switches. Omitted fields keep their value. */
export class UpdateEmailSettingsDto {
  @ApiPropertyOptional({
    description: 'Email the tutor when they approve a class request',
  })
  @IsOptional()
  @IsBoolean()
  classApprovedTutor?: boolean;

  @ApiPropertyOptional({
    description: 'Email the student when their class request is approved',
  })
  @IsOptional()
  @IsBoolean()
  classApprovedStudent?: boolean;

  @ApiPropertyOptional({
    description: 'Remind the tutor 30 minutes before a class',
  })
  @IsOptional()
  @IsBoolean()
  reminder30Tutor?: boolean;

  @ApiPropertyOptional({
    description: 'Remind students 30 minutes before a class',
  })
  @IsOptional()
  @IsBoolean()
  reminder30Student?: boolean;

  @ApiPropertyOptional({
    description: 'Remind students 5 minutes before a class',
  })
  @IsOptional()
  @IsBoolean()
  reminder5Student?: boolean;
}
