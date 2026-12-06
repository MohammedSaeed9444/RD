import { Module } from '@nestjs/common';
import { AppsController } from './apps/apps.controller';
import { AppsService } from './apps/apps.service';
import { AgentGuard } from './auth/agent-token';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { AuditController } from './common/audit.controller';
import { AuditService } from './common/audit.service';
import { MailerService } from './common/mailer.service';
import { EphemeralStore } from './common/stores';
import { ConversationsController } from './conversations/conversations.controller';
import { CustomersController } from './customers/customers.controller';
import { AssignmentService } from './conversations/assignment.service';
import { ConversationsService } from './conversations/conversations.service';
import { SweeperService } from './conversations/sweeper.service';
import { Db } from './db/db.service';
import { HealthController } from './health.controller';
import { IdentityService } from './identity/identity.service';
import { WidgetController, WidgetGuard } from './identity/widget.controller';
import { PlatformController } from './platform/platform.controller';
import { PlatformGuard } from './platform/platform-token';
import { PlatformService } from './platform/platform.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { TicketsController } from './tickets/tickets.controller';
import { TicketsService } from './tickets/tickets.service';
import { WorkspaceController } from './workspace/workspace.controller';
import { AnalyticsService } from './workspace/analytics.service';
import { DashboardService } from './workspace/dashboard.service';
import { WorkspaceService } from './workspace/workspace.service';

/** Modular monolith: one deployable, with modules split by folder. */
@Module({
  controllers: [
    HealthController, AuthController, AppsController, WidgetController,
    ConversationsController, TicketsController, AuditController, WorkspaceController, CustomersController,
    PlatformController,
  ],
  providers: [
    Db, AuditService, MailerService, EphemeralStore, RealtimeGateway,
    AgentGuard, AuthService, AppsService, IdentityService, WidgetGuard,
    PlatformGuard, PlatformService, AssignmentService, ConversationsService, TicketsService, SweeperService, WorkspaceService, DashboardService, AnalyticsService,
  ],
})
export class AppModule {}
