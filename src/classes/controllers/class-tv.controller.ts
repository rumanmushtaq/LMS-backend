import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { ClassTvService } from '../services/class-tv.service';

/** The TV sends its view-only token as `Authorization: Bearer <token>`. */
const tvTokenOf = (req: any): string => {
  const auth = String(req.headers?.authorization ?? '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token)
    throw new UnauthorizedException(
      'This TV is not connected. Enter a new code.',
    );
  return token;
};

/**
 * Watch on TV. `classes/:id/tv` is the person's phone (signed in, as for the
 * class room); `tv/*` is the TV, which signs in to nothing and carries the
 * view-only token it got for a code.
 */
@ApiTags('Classes')
@Controller()
export class ClassTvController {
  constructor(private readonly tv: ClassTvService) {}

  @Post('classes/:id/tv')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get a 6-digit code to show this class on a TV' })
  issueCode(@Req() req: any, @Param('id') id: string) {
    return this.tv.issueCode(id, req.user._id.toString());
  }

  @Get('classes/:id/tv')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Is a TV showing this class for me?' })
  status(@Req() req: any, @Param('id') id: string) {
    return this.tv.status(id, req.user._id.toString());
  }

  @Delete('classes/:id/tv')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Disconnect my TV from this class' })
  async disconnect(@Req() req: any, @Param('id') id: string) {
    await this.tv.disconnect(id, req.user._id.toString());
    return { ok: true };
  }

  // Ten tries a minute per address: a code lives 10 minutes, so guessing
  // one of a million is hopeless.
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('tv/pair')
  @HttpCode(200)
  @ApiOperation({ summary: 'TV: trade a code for a view-only class token' })
  pair(@Body() body: { code?: string }) {
    return this.tv.pair(String(body?.code ?? ''));
  }

  @Public()
  @Get('tv/room')
  @ApiOperation({ summary: 'TV: how to show the class (view-only)' })
  room(@Req() req: any) {
    return this.tv.room(tvTokenOf(req));
  }

  @Public()
  @Post('tv/presence')
  @HttpCode(200)
  @ApiOperation({ summary: 'TV: ping every 30 s; says when the TV must stop' })
  async presence(@Req() req: any) {
    const result = await this.tv.presence(tvTokenOf(req));
    return result.state === 'ended'
      ? { ...result, message: this.tv.endedMessage(result.reason) }
      : result;
  }

  @Public()
  @Post('tv/leave')
  @HttpCode(200)
  @ApiOperation({ summary: 'TV: stop showing the class' })
  async leave(@Req() req: any) {
    await this.tv.leave(tvTokenOf(req));
    return { ok: true };
  }
}
