import {
  Body, CanActivate, Controller, ExecutionContext, Get, HttpCode, Injectable, Param, Post, Query, Req, UseGuards,
  createParamDecorator,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { bearer, clientIp, fail, parse, uuid } from '../common/http';
import { ConversationsService } from '../conversations/conversations.service';
import { WorkspaceService } from '../workspace/workspace.service';
import { IdentityService, WidgetContext } from './identity.service';

@Injectable()
export class WidgetGuard implements CanActivate {
  constructor(private identity: IdentityService) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<Request & { widget?: WidgetContext }>();
    const token = bearer(req);
    const session = token ? await this.identity.resolveSession(token) : null;
    if (!session) fail(401, 'session_invalid');
    req.widget = session;
    return true;
  }
}

const Widget = createParamDecorator((_: unknown, ctx: ExecutionContext): WidgetContext => ctx.switchToHttp().getRequest().widget);

const messageBody = z.object({
  body: z.string().trim().min(1).max(10_000),
  clientMessageId: z.string().min(8).max(100),
});

/** Endpoints the embedded widget calls. Everything except /session needs a widget session. */
@Controller('v1/widget')
export class WidgetController {
  constructor(
    private identity: IdentityService,
    private conversations: ConversationsService,
    private workspace: WorkspaceService,
  ) {}

  /** Greeting, away message, whether the team is online, and whether ratings are on. */
  @Get('config')
  @UseGuards(WidgetGuard)
  config(@Widget() w: WidgetContext) {
    return this.workspace.widgetConfig(w.workspaceId);
  }

  @Post('conversations/:id/read')
  @HttpCode(200)
  @UseGuards(WidgetGuard)
  read(@Widget() w: WidgetContext, @Param('id') id: string) {
    return this.conversations.markReadByCustomer(w.workspaceId, w.customerId, parse(uuid, id));
  }

  @Post('conversations/:id/rating')
  @UseGuards(WidgetGuard)
  rate(@Widget() w: WidgetContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(z.object({
      rating: z.number().int().min(1).max(5),
      comment: z.string().trim().max(2000).optional(),
    }), body);
    return this.conversations.rateByCustomer(w.workspaceId, w.customerId, parse(uuid, id), input.rating, input.comment || undefined);
  }

  @Post('session')
  @HttpCode(200)
  session(@Body() body: unknown, @Req() req: Request) {
    const input = parse(z.object({
      widgetKey: z.string().min(1).max(100),
      identityToken: z.string().max(8192).optional(),
      guestToken: z.string().max(200).optional(),
      // What the browser reports, shown to agents as contact properties.
      context: z.object({
        locale: z.string().max(35).optional(),
        timeZone: z.string().max(64).optional(),
        language: z.string().max(35).optional(),
      }).optional(),
      // Who the website says is signed in. Not verified: it only names this browser's guest.
      profile: z.object({
        name: z.string().trim().min(1).max(100).optional(),
        email: z.string().trim().email().max(254).optional(),
        username: z.string().trim().min(1).max(64).optional(),
      }).optional(),
    }), body);
    return this.identity.createSession({
      ...input,
      origin: req.headers.origin,
      ip: clientIp(req),
      userAgent: req.headers['user-agent'],
    });
  }

  @Post('logout')
  @HttpCode(200)
  @UseGuards(WidgetGuard)
  logout(@Widget() w: WidgetContext) {
    return this.identity.logout(w);
  }

  @Get('conversations')
  @UseGuards(WidgetGuard)
  list(@Widget() w: WidgetContext) {
    return this.conversations.listForCustomer(w.workspaceId, w.customerId);
  }

  @Post('conversations')
  @UseGuards(WidgetGuard)
  start(@Widget() w: WidgetContext, @Body() body: unknown) {
    const input = parse(messageBody, body);
    return this.conversations.startByCustomer(w.workspaceId, w.appId, w.customerId, input.body, input.clientMessageId);
  }

  @Get('conversations/:id/messages')
  @UseGuards(WidgetGuard)
  messages(@Widget() w: WidgetContext, @Param('id') id: string, @Query('after') after?: string) {
    return this.conversations.messagesForCustomer(w.workspaceId, w.customerId, parse(uuid, id),
      after ? parse(z.string().datetime({ offset: true }), after) : undefined);
  }

  @Post('conversations/:id/messages')
  @UseGuards(WidgetGuard)
  reply(@Widget() w: WidgetContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(messageBody, body);
    return this.conversations.replyByCustomer(w.workspaceId, w.appId, w.customerId, parse(uuid, id), input.body, input.clientMessageId);
  }
}
