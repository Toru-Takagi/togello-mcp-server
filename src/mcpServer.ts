import { McpServer } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { z as legacyZod } from 'zod/v3'
import { completeActivityLogHandler } from './handlers/tool/completeActivityLogHandler.js'
import {
  createSchedulingPollHandler,
  createSchedulingPollInputSchema,
  gathersCreateScope,
} from './handlers/tool/createSchedulingPollHandler.js'
import { createTaskHandler } from './handlers/tool/createTaskHandler.js'
import { deleteTaskHandler } from './handlers/tool/deleteTaskHandler.js'
import {
  gathersReadScope,
  getActiveGathersHandler,
} from './handlers/tool/getActiveGathersHandler.js'
import { getActivityItemListHandler } from './handlers/tool/getActivityItemListHandler.js'
import { getActivityLogListHandler } from './handlers/tool/getActivityLogListHandler.js'
import { getCalendarDateMemoHandler } from './handlers/tool/getCalendarDateMemoHandler.js'
import { getJapanCurrentTimeHandler } from './handlers/tool/getJapanCurrentTimeHandler.js'
import { getTodayCalendarHandler } from './handlers/tool/getTodayCalendarHandler.js'
import { getTodoCategoryListHandler } from './handlers/tool/getTodoCategoryListHandler.js'
import { getTodoListHandler } from './handlers/tool/getTodoListHandler.js'
import { startActivityLogHandler } from './handlers/tool/startActivityLogHandler.js'
import { errorToolResponse } from './handlers/tool/toolResponse.js'
import { updateCalendarDateMemoHandler } from './handlers/tool/updateCalendarDateMemoHandler.js'
import { updateTaskHandler } from './handlers/tool/updateTaskHandler.js'
import { runWithUpstreamToken } from './upstreamTokenContext.js'

export type UpstreamTokenResolver = (sessionId?: string) => string | undefined

export type CreateMcpServerOptions = {
  resolveUpstreamToken?: UpstreamTokenResolver
  requireUpstreamToken?: boolean
  oauthResourceMetadataUrl?: string
}

type ToolExtra = {
  sessionId?: string
}

type ToolHandler<TArgs extends Record<string, unknown>> = (
  args: TArgs,
  extra: ToolExtra,
) => CallToolResult | Promise<CallToolResult>

const calendarDateMemoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
const legacyDateTimeSchema = legacyZod.string().datetime({ offset: true })
const rfc3339DateTimeSchema = z
  .string()
  .refine((value) => legacyDateTimeSchema.safeParse(value).success)
  .meta({ format: 'date-time' })

const readOnlyToolAnnotations = {
  readOnlyHint: true,
  openWorldHint: false,
  destructiveHint: false,
}

const privateWriteToolAnnotations = {
  readOnlyHint: false,
  openWorldHint: false,
  destructiveHint: false,
}

const privateOverwriteToolAnnotations = {
  readOnlyHint: false,
  openWorldHint: false,
  destructiveHint: true,
}

function withUpstreamToken<TArgs extends Record<string, unknown>>(
  cb: ToolHandler<TArgs>,
  resolveUpstreamToken?: UpstreamTokenResolver,
  requireUpstreamToken = false,
): ToolHandler<TArgs> {
  return async (args, extra) => {
    const token = resolveUpstreamToken?.(extra.sessionId)
    if (!token && requireUpstreamToken) {
      return errorToolResponse(
        'Remote passthrough auth requires a Togello API token from the client Authorization header.',
      )
    }
    if (!token) {
      return await cb(args, extra)
    }
    return await runWithUpstreamToken(token, () => cb(args, extra))
  }
}

export function createMcpServer(
  options: CreateMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: 'togello',
      version: '1.0.0',
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  )

  server.registerTool(
    'get-tasks-list',
    {
      description:
        'Retrieves tasks from the TODO feature. By default it returns incomplete tasks. For tasks completed yesterday or during another period, set completionStatus to COMPLETED and pass completedStartDate and completedEndDate as RFC3339 date-times. Recognizes task uuid / task name / status / detail / completed date and time / scheduled start date and time / scheduled end date and time / deadline date and time / priority / category',
      inputSchema: z.object({
        categoryUUIDs: z
          .array(z.string())
          .optional()
          .describe('Filters tasks by specified category UUIDs.'),
        completionStatus: z
          .enum(['INCOMPLETE', 'COMPLETED'])
          .optional()
          .describe(
            'Filters tasks by completion state. Omit this to retrieve incomplete tasks by default. Use COMPLETED for completed tasks.',
          ),
        completedStartDate: rfc3339DateTimeSchema
          .optional()
          .describe(
            'Inclusive completed-at range start in RFC3339 format, for example yesterday at 00:00:00+09:00.',
          ),
        completedEndDate: rfc3339DateTimeSchema
          .optional()
          .describe(
            'Exclusive completed-at range end in RFC3339 format, for example today at 00:00:00+09:00 when retrieving yesterday.',
          ),
      }),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getTodoListHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'create-task',
    {
      description: 'Creates a new task in the TODO feature.',
      inputSchema: z.object({
        taskName: z.string().describe('create task name'),
        status: z
          .enum(['TODO', 'PENDING', 'DOING', 'DONE'])
          .optional()
          .describe(
            'Optional. Creates the task with the specified todo status.',
          ),
        categoryUUID: z
          .string()
          .optional()
          .describe('category UUID. category UUID of get-todo-category-list'),
        scheduledStartDate: z
          .string()
          .optional()
          .describe('Scheduled start date in ISO format.'),
        scheduledEndDate: z
          .string()
          .optional()
          .describe('Scheduled end date in ISO format.'),
        deadlineDateTime: z
          .string()
          .optional()
          .describe('Deadline date and time in ISO format.'),
        url: z
          .string()
          .optional()
          .describe('Optional URL associated with the task.'),
        detail: z
          .string()
          .optional()
          .describe('Optional detail associated with the task.'),
      }),
      annotations: privateWriteToolAnnotations,
    },
    withUpstreamToken(
      createTaskHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'update-task',
    {
      description: 'Updates a task in the TODO feature.',
      inputSchema: z.object({
        todoUUID: z
          .guid()
          .describe(
            'Task UUID. Please specify the task uuid (todo uuid) obtained from get-tasks-list. You cannot use this tool without specifying it.',
          ),
        taskName: z
          .string()
          .optional()
          .describe(
            'Optional task name. If omitted, the current task name is kept.',
          ),
        isCompleted: z
          .boolean()
          .optional()
          .describe(
            'Optional. Backward-compatible completion update. true marks the task done. false preserves existing TODO or DOING tasks and reopens DONE tasks to TODO.',
          ),
        status: z
          .enum(['TODO', 'PENDING', 'DOING', 'DONE'])
          .optional()
          .describe(
            'Optional. Updates the todo status directly. Use this to switch tasks between TODO, PENDING, DOING, and DONE.',
          ),
        categoryUUID: z
          .guid()
          .nullable()
          .optional()
          .describe(
            'Optional category UUID associated with the task. Use get-todo-category-list to obtain a valid category UUID. Set to null to remove the current category. If omitted, the current value is kept.',
          ),
        scheduledStartDate: z
          .string()
          .optional()
          .describe(
            'Scheduled start date in ISO format. If omitted, the current value is kept.',
          ),
        scheduledEndDate: z
          .string()
          .optional()
          .describe(
            'Scheduled end date in ISO format. If omitted, the current value is kept.',
          ),
        deadlineDateTime: z
          .string()
          .optional()
          .describe(
            'Deadline date and time in ISO format. If omitted, the current value is kept.',
          ),
        url: z
          .string()
          .optional()
          .describe(
            'Optional URL associated with the task. If omitted, the current value is kept.',
          ),
        detail: z
          .string()
          .optional()
          .describe(
            'Optional detail associated with the task. If omitted, the current value is kept.',
          ),
      }),
      annotations: privateOverwriteToolAnnotations,
    },
    withUpstreamToken(
      updateTaskHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'delete-task',
    {
      description:
        'Permanently deletes a single task from the TODO feature. Use only when the user requests deletion or removal. Specify the todoUUID obtained from get-tasks-list; clarify the target if ambiguous. To complete a task, use update-task with status DONE. To find completed tasks, call get-tasks-list with completionStatus COMPLETED. Repeated deletion succeeds when no task owned by the caller matches; success does not confirm that a task previously existed.',
      inputSchema: z.strictObject({
        todoUUID: z.guid().describe('Task UUID obtained from get-tasks-list.'),
      }),
      annotations: {
        ...privateOverwriteToolAnnotations,
        idempotentHint: true,
      },
    },
    withUpstreamToken(
      deleteTaskHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'get-calendar-date-memo',
    {
      description:
        'Retrieves a calendar date memo for the specified date. Recognizes target date and memo content.',
      inputSchema: z.object({
        date: calendarDateMemoDateSchema.describe(
          'Target date in YYYY-MM-DD format.',
        ),
      }),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getCalendarDateMemoHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'update-calendar-date-memo',
    {
      description: 'Updates a calendar date memo for the specified date.',
      inputSchema: z.object({
        date: calendarDateMemoDateSchema.describe(
          'Target date in YYYY-MM-DD format.',
        ),
        memo: z
          .string()
          .describe(
            'Memo content for the date. Pass an empty or whitespace-only string to clear the memo.',
          ),
      }),
      annotations: privateOverwriteToolAnnotations,
    },
    withUpstreamToken(
      updateCalendarDateMemoHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'get-todo-category-list',
    {
      description:
        'Retrieves the list of categories from the TODO feature. Recognizes category name / category UUID',
      inputSchema: z.object({}),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getTodoCategoryListHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'get-today-calendar',
    {
      description:
        'Retrieves scheduled events for yesterday/today/tomorrow from the linked Google Calendar. Recognizes event name / start date and time / end date and time. ',
      inputSchema: z.object({}),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getTodayCalendarHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'get-activity-item-list',
    {
      description:
        'Retrieves the list of activity items from the integration feature. Recognizes activity item UUID / item name',
      inputSchema: z.object({}),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getActivityItemListHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'get-activity-log-list',
    {
      description:
        'Retrieves the list of activity logs from the integration feature. Since it is a record of what the person has done, if all the end dates are filled in, this person is not doing anything now. If there is one with a null end date, there should be at most one, and if there is one, it means that the person is doing it now. Recognizes activity log UUID / start date and time / end date and time / item name.',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .positive()
          .max(300)
          .optional()
          .describe(
            'Optional maximum number of activity logs to retrieve. Defaults to 300.',
          ),
      }),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getActivityLogListHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'start-activity-log',
    {
      description: 'Starts an activity log.',
      inputSchema: z.object({
        activityItemName: z
          .string()
          .describe(
            'You must specify a valid itemName obtained from get-activity-item-list. This tool requires a pre-existing activity item.',
          ),
      }),
      annotations: privateWriteToolAnnotations,
    },
    withUpstreamToken(
      startActivityLogHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'complete-activity-log',
    {
      description: 'Completes an activity log.',
      inputSchema: z.object({
        activityLogUUID: z
          .guid()
          .describe(
            'You must specify a valid activityLogUUID obtained from get-activity-log-list. This tool requires an existing activity log.',
          ),
      }),
      annotations: privateOverwriteToolAnnotations,
    },
    withUpstreamToken(
      completeActivityLogHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )
  server.registerTool(
    'get-japan-current-time',
    {
      description: 'Returns the current time in Japan (JST).',
      inputSchema: z.object({}),
      annotations: readOnlyToolAnnotations,
    },
    withUpstreamToken(
      getJapanCurrentTimeHandler,
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )

  server.registerTool(
    'list-active-scheduling-polls',
    {
      description:
        'Lists active scheduling polls (ADJUSTMENT), confirmed events (CONFIRM), and recruitments (RECRUITMENT) created or previously viewed by the authenticated user. Unconfirmed polls remain active until the adjustment end time; confirmed events and recruitments remain active until their start time, inclusive. Events that have already started are excluded. Requires the gathers:read OAuth scope.',
      inputSchema: z.strictObject({}),
      annotations: readOnlyToolAnnotations,
      _meta: {
        securitySchemes: [{ type: 'oauth2', scopes: [gathersReadScope] }],
      },
    },
    withUpstreamToken(
      () => getActiveGathersHandler(options.oauthResourceMetadataUrl),
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )

  server.registerTool(
    'create-scheduling-poll',
    {
      description:
        'Creates a new Togello scheduling poll and returns its gatherUUID and participant URL. Present the returned URL to the user. Requires the gathers:create OAuth scope. If creation cannot be confirmed, check Togello before retrying.',
      inputSchema: createSchedulingPollInputSchema,
      annotations: { ...privateWriteToolAnnotations, idempotentHint: false },
      _meta: {
        securitySchemes: [{ type: 'oauth2', scopes: [gathersCreateScope] }],
      },
    },
    withUpstreamToken(
      (args) =>
        createSchedulingPollHandler(args, options.oauthResourceMetadataUrl),
      options.resolveUpstreamToken,
      options.requireUpstreamToken,
    ),
  )

  return server
}
