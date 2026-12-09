import { z } from 'zod'
import { HttpStatusError, MissingApiTokenError, httpClient } from '../../client.js'
import {
  errorToolResponse,
  jsonToolResponse,
  oauthScopeToolResponse,
} from './toolResponse.js'

export const gathersCreateScope = 'gathers:create'

const dateTimeSchema = z.iso.datetime({ offset: true })
const candidateStartDateTimeSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:00(?:\.0+)?(?:[Zz]|[+-]\d{2}:\d{2})$/,
    'Use RFC 3339 with an explicit time zone and zero seconds and fractional seconds.',
  )
  .refine((value) => dateTimeSchema.safeParse(value.toUpperCase()).success, {
    message: 'Use a valid date, time, and UTC offset.',
  })

export const createSchedulingPollInputSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .refine((title) => [...title].length <= 100, {
      message: 'Use at most 100 characters after trimming.',
    })
    .describe('Poll title, 1 to 100 characters after trimming.'),
  candidateStartDateTimes: z
    .array(candidateStartDateTimeSchema)
    .min(1)
    .max(100)
    .refine(
      (values) =>
        new Set(values.map((value) => Date.parse(value))).size === values.length,
      { message: 'Each candidate must represent a different instant.' },
    )
    .describe(
      'Candidate start times in RFC 3339 with an explicit time zone and minute precision, for example 2099-01-15T10:30:00+09:00. Different times on the same day are allowed.',
    ),
})

const createSchedulingPollResponseSchema = z.object({
  gatherUUID: z.guid(),
  url: z.string().refine(
    (value) => /^https?:\/\/[^\s]+$/i.test(value) && URL.canParse(value),
  ),
})

type CreateSchedulingPollInput = z.infer<typeof createSchedulingPollInputSchema>

export const createSchedulingPollHandler = async (
  body: CreateSchedulingPollInput,
  resourceMetadataUrl?: string,
) => {
  try {
    const response = await httpClient.postJson<unknown, CreateSchedulingPollInput>({
      path: '/v2/integration/gathers',
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    const result = createSchedulingPollResponseSchema.safeParse(response)
    if (result.success) {
      return jsonToolResponse(result.data)
    }
  } catch (error) {
    if (
      error instanceof MissingApiTokenError ||
      (error instanceof HttpStatusError && error.status === 401)
    ) {
      return errorToolResponse(
        'A valid Togello OAuth access token with gathers:create is required. Reconnect or reauthorize with Togello OAuth.',
      )
    }
    if (error instanceof HttpStatusError) {
      if (error.status === 403) {
        return oauthScopeToolResponse(gathersCreateScope, resourceMetadataUrl)
      }
      if (error.status === 400) {
        return errorToolResponse(
          'Togello rejected the scheduling poll input. Check the title and candidate start times before trying again.',
        )
      }
      if (error.status === 413) {
        return errorToolResponse(
          'Togello rejected the scheduling poll because the request was too large.',
        )
      }
    }
  }

  return errorToolResponse(
    'Could not confirm whether Togello created the scheduling poll. Check Togello for the poll before trying again.',
  )
}
