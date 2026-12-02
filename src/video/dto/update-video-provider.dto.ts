import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

/** An admin's change to one video service. -1 on a limit means "no limit". */
export class UpdateVideoProviderDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ description: 'Lower runs first' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  order?: number;

  @ApiPropertyOptional({ description: 'Free participant-minutes a month; -1 = no limit' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  monthlyLimitMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(1000)
  maxParticipants?: number;

  @ApiPropertyOptional({ description: 'People at once across classes; -1 = no cap' })
  @IsOptional()
  @IsInt()
  @Min(-1)
  maxConcurrentParticipants?: number;
}
