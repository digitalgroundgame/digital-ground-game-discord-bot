import { REST } from '@discordjs/rest'
import { Options, Partials } from 'discord.js'
import { createRequire } from 'node:module'

import { type Button } from './buttons/index.js'
import { runCalendarSyncCli } from './calendar-sync-cli.js'
import {
  AttendanceTrackCommand,
  CensusCommand,
  ContentCommand,
  DevCommand,
  FindWorkCommand,
  GrantAccessCommand,
  HelpCommand,
  InfoCommand,
  KudosCommand,
  LinkAccountCommand,
  PingSkillRoleCommand,
  PragPapersCommand,
  RulesCommand,
  StopAttendanceTrackCommand,
  TestCommand,
} from './commands/chat/index.js'
import {
  ChatCommandMetadata,
  MessageCommandMetadata,
  UserCommandMetadata,
  type Command,
} from './commands/index.js'
import { getClientId, validateEnv } from './config/environment.js'
import { ONBOARDING_CONFIGS, SendOnboarding } from './commands/user/index.js'
import { GitHubExcludedTeamSlugs, KudosGiveAllowedRoleKeys } from './constants/index.js'
import { createDatabase, type Database } from './database/index.js'
import {
  ButtonHandler,
  CommandHandler,
  DmReactionHandler,
  GuildJoinHandler,
  GuildLeaveHandler,
  GuildMemberAddHandler,
  GuildMemberUpdateHandler,
  GuildScheduledEventHandler,
  MessageHandler,
  ReactionHandler,
  TriggerHandler,
  VoiceStateUpdateHandler,
} from './events/index.js'
import { CustomClient } from './extensions/index.js'
import {
  AutoCloseWelcomeThreadsJob,
  PayFindWorkJob,
  RefreshGitHubIssuesJob,
  RefreshGitHubPullRequestsJob,
  RefreshGitHubTeamsJob,
  SyncDggpGoogleCalendarJob,
  type Job,
} from './jobs/index.js'
import { Bot } from './models/bot.js'
import { KudosReaction, type Reaction } from './reactions/index.js'
import { syncDggpScheduledEventsToGoogle } from './services/sync-dggp-google-calendar.js'
import {
  AttendanceService,
  CommandRegistrationService,
  ContentService,
  CrmService,
  EventDataService,
  FindWorkPayoutService,
  GitHubIssuesService,
  GitHubPullRequestsService,
  GitHubTeamsService,
  GoogleCalendarService,
  GoogleGroupsService,
  JobService,
  KudosService,
  Logger,
  UserService,
  WorkClaimService,
} from './services/index.js'
import { CTAPostTrigger } from './triggers/cta-post.js'
import { type Trigger } from './triggers/index.js'

const require = createRequire(import.meta.url)
const Config = require('../config/config.json')
const Logs = require('../lang/logs.json')

// Wait for any final logs to be written, then exit with the code already set
// on process.exitCode. Exiting hard matters: as a sharding child the open IPC
// channel to the manager would otherwise keep the event loop alive and the
// process would hang instead of exiting.
async function flushLogsAndExit(): Promise<never> {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  process.exit()
}

async function start(): Promise<void> {
  if (process.argv[2] === 'calendar' && process.argv[3] === 'sync') {
    validateEnv('calendar')
    try {
      await runCalendarSyncCli()
    } catch (error) {
      Logger.error(Logs.error.unspecified, error)
      process.exitCode = 1
    }
    await flushLogsAndExit()
  }

  // Register
  if (process.argv[2] == 'commands') {
    validateEnv('commands')
    try {
      const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN)
      const commandRegistrationService = new CommandRegistrationService(rest)
      const localCmds = [
        ...Object.values(ChatCommandMetadata).sort((a, b) => (a.name > b.name ? 1 : -1)),
        ...Object.values(MessageCommandMetadata).sort((a, b) => (a.name > b.name ? 1 : -1)),
        ...Object.values(UserCommandMetadata).sort((a, b) => (a.name > b.name ? 1 : -1)),
      ]
      await commandRegistrationService.process(localCmds, process.argv)
    } catch (error) {
      Logger.error(Logs.error.commandAction, error)
      process.exitCode = 1
    }
    await flushLogsAndExit()
  }

  validateEnv('bot')

  // Services
  const eventDataService = new EventDataService()
  const attendanceService = new AttendanceService()
  const crmService = Config.crm.enabled ? new CrmService() : undefined
  if (!crmService) {
    Logger.warn(
      'CRM integration disabled via config — attendance will not be recorded in the CRM, and DMs will not be forwarded to it.',
    )
  }

  // Client
  const client = new CustomClient({
    intents: Config.client.intents,
    partials: (Config.client.partials as string[]).map((partial) => Partials[partial]),
    makeCache: Options.cacheWithLimits({
      // Keep default caching behavior
      ...Options.DefaultMakeCacheSettings,
      // Override specific options from config
      ...Config.client.caches,
    }),
    enforceNonce: true,
  })

  // Service account used by /grant-access to manage Google Group membership.
  const googleGroupsService = new GoogleGroupsService(
    process.env.GOOGLE_CALENDAR_CREDENTIALS ?? process.env.GOOGLE_APPLICATION_CREDENTIALS,
    process.env.GOOGLE_WORKSPACE_ADMIN_SUBJECT ?? process.env.GOOGLE_CALENDAR_IMPERSONATION_SUBJECT,
  )
  if (!googleGroupsService.isConfigured()) {
    Logger.warn(
      '/grant-access: disabled for service:google — set GOOGLE_APPLICATION_CREDENTIALS (or GOOGLE_CALENDAR_CREDENTIALS) and GOOGLE_WORKSPACE_ADMIN_SUBJECT (or GOOGLE_CALENDAR_IMPERSONATION_SUBJECT) — the Workspace admin email the service account impersonates. /link-account remains available.',
    )
  }

  // Token and org used by /grant-access to discover GitHub teams and manage
  // their membership. Fails closed: every team not excluded is grantable, so
  // the token is withheld until at least one team is excluded.
  const githubExclusionsSet = GitHubExcludedTeamSlugs.size > 0
  const githubTeamsService = new GitHubTeamsService(
    githubExclusionsSet ? process.env.GITHUB_TEAMS_TOKEN : undefined,
    process.env.GITHUB_TEAMS_ORG,
  )
  if (!githubExclusionsSet && process.env.GITHUB_TEAMS_TOKEN?.trim()) {
    Logger.warn(
      '/grant-access: disabled for service:github — grantAccess.excludeTeams in config.json is empty, which would make every org team grantable. List at least one team slug (e.g. an admin or leadership team) to enable it.',
    )
  } else if (!githubTeamsService.isConfigured()) {
    Logger.warn(
      '/grant-access: disabled for service:github — set GITHUB_TEAMS_TOKEN (a token from an org owner or team maintainer with the Members org permission / admin:org scope) and GITHUB_TEAMS_ORG (the organization its teams are read from). /link-account remains available.',
    )
  }

  // A separate token from GITHUB_TEAMS_TOKEN on purpose: /find-work is open
  // to every member, and the credential it reaches should not also be able to
  // change organization membership.
  const githubIssuesService = new GitHubIssuesService(
    process.env.GITHUB_ISSUES_TOKEN,
    process.env.GITHUB_TEAMS_ORG,
  )
  if (!githubIssuesService.isConfigured()) {
    Logger.warn(
      '/find-work: disabled — set GITHUB_ISSUES_TOKEN (repository Issues and Pull requests read & write, plus Metadata) and GITHUB_TEAMS_ORG (the organization its public repositories are read from).',
    )
  }

  // Review suggestions ride on the same token and org as the issue pool.
  const githubPullRequestsService = new GitHubPullRequestsService(
    process.env.GITHUB_ISSUES_TOKEN,
    process.env.GITHUB_TEAMS_ORG,
  )

  let database: Database | undefined
  if (process.env.SQLITE_PATH) {
    try {
      database = createDatabase()
    } catch (error) {
      Logger.error(
        'Failed to initialize the database; /link-account and /grant-access will be unavailable, and /content edits will not persist.',
        error,
      )
    }
  }
  // Stores the external accounts members link via /link-account, and is read
  // by /grant-access to resolve a member's Google email.
  const userService = database ? new UserService(database) : undefined
  const workClaimService = database ? new WorkClaimService(database) : undefined
  // Backs /democracy-points and the kudos reaction. Without a database, the command reports
  // itself as unconfigured and the reaction isn't registered.
  const kudosService = database ? new KudosService(database) : undefined
  if (KudosGiveAllowedRoleKeys.length === 0) {
    Logger.info(
      'Democracy Points giving is open to all members (config.kudos.allowedRoleKeys is empty)',
    )
  }
  // Resolves runtime-editable content. Always available — without a database
  // it serves the registry defaults and rejects edits.
  const contentService = new ContentService(database)

  const voiceStateUpdateHandler = new VoiceStateUpdateHandler(attendanceService, crmService, client)

  // Commands
  const commands: Command[] = [
    // Chat Commands
    new DevCommand(),
    new HelpCommand(),
    new InfoCommand(),
    new TestCommand(),
    new RulesCommand(),
    new PragPapersCommand(),
    new CensusCommand(),
    new AttendanceTrackCommand(attendanceService, crmService),
    new StopAttendanceTrackCommand(attendanceService, voiceStateUpdateHandler),
    new GrantAccessCommand(googleGroupsService, userService, githubTeamsService),
    new LinkAccountCommand(userService),
    new ContentCommand(contentService),
    new PingSkillRoleCommand(),
    new FindWorkCommand(
      githubIssuesService,
      userService,
      workClaimService,
      githubPullRequestsService,
      // Read-only here: /find-work only lists the member's teams. Granting
      // stays with /grant-access.
      githubTeamsService,
    ),
    new KudosCommand(kudosService),

    // User Context Commands
    ...ONBOARDING_CONFIGS.map((config) => new SendOnboarding(config, contentService)),
  ]

  // Buttons
  const buttons: Button[] = [
    // TODO: Add new buttons here
  ]

  // Reactions
  const reactions: Reaction[] = [
    // TODO: Add new reactions here
    ...(kudosService ? [new KudosReaction(kudosService)] : []),
  ]

  // Triggers
  const triggers: Trigger[] = [
    // TODO: Add new triggers here
    new CTAPostTrigger(),
  ]

  // Google Calendar sync — service account JSON key path
  const googleCalendarService = new GoogleCalendarService(
    process.env.GOOGLE_CALENDAR_ID,
    process.env.GOOGLE_CALENDAR_CREDENTIALS ?? process.env.GOOGLE_APPLICATION_CREDENTIALS,
    process.env.GOOGLE_CALENDAR_IMPERSONATION_SUBJECT,
  )
  // Event handlers
  const guildJoinHandler = new GuildJoinHandler(eventDataService)
  const guildLeaveHandler = new GuildLeaveHandler()
  const guildMemberAddHandler = new GuildMemberAddHandler(contentService)
  const guildMemberUpdateHandler = new GuildMemberUpdateHandler([])
  const commandHandler = new CommandHandler(commands, eventDataService)
  const buttonHandler = new ButtonHandler(buttons, eventDataService)
  const triggerHandler = new TriggerHandler(triggers, eventDataService)
  const messageHandler = new MessageHandler(triggerHandler, crmService)
  const reactionHandler = new ReactionHandler(reactions, eventDataService)
  const dmReactionHandler = new DmReactionHandler(crmService)
  const guildScheduledEventHandler = new GuildScheduledEventHandler(googleCalendarService)

  // Jobs
  const jobs: Job[] = [
    new AutoCloseWelcomeThreadsJob(client),
    new SyncDggpGoogleCalendarJob(client, googleCalendarService),
  ]
  // Keeps the /grant-access GitHub team list current. Pointless without a
  // token and org, and the service would no-op anyway.
  if (githubTeamsService.isConfigured()) {
    jobs.push(new RefreshGitHubTeamsJob(githubTeamsService))
  }
  // Keeps the /find-work pool current. Same reasoning as above.
  if (githubIssuesService.isConfigured()) {
    jobs.push(new RefreshGitHubIssuesJob(githubIssuesService))
  }
  if (githubPullRequestsService.isConfigured()) {
    jobs.push(new RefreshGitHubPullRequestsJob(githubPullRequestsService))
  }
  // Pays Democracy Points for finished /find-work claims. The bot's
  // application id is its user id, and is recorded as the giver.
  if (githubIssuesService.isConfigured() && workClaimService) {
    jobs.push(
      new PayFindWorkJob(
        new FindWorkPayoutService(
          githubIssuesService,
          githubPullRequestsService,
          workClaimService,
          getClientId(),
        ),
      ),
    )
  }

  // Bot
  const bot = new Bot(
    process.env.DISCORD_BOT_TOKEN,
    client,
    guildJoinHandler,
    guildLeaveHandler,
    guildMemberAddHandler,
    guildMemberUpdateHandler,
    messageHandler,
    commandHandler,
    buttonHandler,
    reactionHandler,
    guildScheduledEventHandler,
    new JobService(jobs),
    voiceStateUpdateHandler,
    // onBotReady callback: warm the GitHub caches and run an immediate
    // Google Calendar sync once after bot is ready
    async () => {
      // None of these are awaited, so the calendar sync isn't held up; failures
      // are logged by each service and leave the hourly jobs to retry.
      if (githubTeamsService.isConfigured()) {
        void githubTeamsService.refreshTeams()
      }
      // Without this, /find-work offers nothing until the first hourly refresh
      // after every restart.
      if (githubIssuesService.isConfigured()) {
        void githubIssuesService.refreshIssues()
      }
      if (githubPullRequestsService.isConfigured()) {
        void githubPullRequestsService.refresh()
      }

      try {
        await syncDggpScheduledEventsToGoogle(client, googleCalendarService)
      } catch (error) {
        Logger.error(
          Logs.error.calendarSync.replace('{EVENT_NAME}', 'immediate startup sync'),
          error,
        )
      }
    },
    dmReactionHandler,
  )

  await bot.start()
}

process.on('unhandledRejection', (reason, _promise) => {
  Logger.error(Logs.error.unhandledRejection, reason)
})

start().catch(async (error) => {
  Logger.error(Logs.error.unspecified, error)
  process.exitCode = 1
  await flushLogsAndExit()
})
