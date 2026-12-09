import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node'
import {
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
} from '@modelcontextprotocol/server'
import { SSEServerTransport } from '@modelcontextprotocol/server-legacy/sse'
import { parseBearerToken } from './bearerToken.js'
import { gathersCreateScope } from './handlers/tool/createSchedulingPollHandler.js'
import { gathersReadScope } from './handlers/tool/getActiveGathersHandler.js'
import { type UpstreamTokenResolver, createMcpServer } from './mcpServer.js'

export type RemoteAuthMode = 'passthrough' | 'env'

export type StartRemoteServerOptions = {
  host: string
  port: number
  authMode: RemoteAuthMode
  publicBaseUrl: string
  oauthIssuer: string
  mcpPath?: string
  ssePath?: string
  messagePath?: string
  sseKeepAliveMs?: number
  openaiAppsChallengeToken?: string
  museChallengeToken?: string
}

type SseSession = {
  transport: SSEServerTransport
  upstreamToken?: string
}

type StreamableSession = {
  transport: NodeStreamableHTTPServerTransport
  upstreamToken?: string
  closeMcpServer: () => Promise<void>
}

type OAuthProtectedResourceMetadata = {
  resource: string
  authorization_servers: string[]
  scopes_supported: string[]
  bearer_methods_supported: string[]
}

type OAuthAuthorizationServerMetadata = {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint: string
  scopes_supported: string[]
  response_types_supported: string[]
  grant_types_supported: string[]
  code_challenge_methods_supported: string[]
  token_endpoint_auth_methods_supported: string[]
}

const authorizationServerMetadataPath =
  '/.well-known/oauth-authorization-server'
const authorizationServerMetadataCorsHeaders = {
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, MCP-Protocol-Version, mcp-protocol-version',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Origin': '*',
} as const
const protectedResourceMetadataPath = '/.well-known/oauth-protected-resource'
const openaiAppsChallengePath = '/.well-known/openai-apps-challenge'
const museChallengePrefix = '/.well-known/muse-challenge/'
const maxRequestBodyBytes = 1_000_000
const supportedScopes = [
  'offline_access',
  'tasks:read',
  'tasks:write',
  'activity:read',
  'activity:write',
  'calendar:read',
  gathersReadScope,
  gathersCreateScope,
]

export async function startRemoteServer(
  options: StartRemoteServerOptions,
): Promise<ReturnType<typeof createServer>> {
  const museChallengeToken = options.museChallengeToken
  if (
    museChallengeToken !== undefined &&
    museChallengeToken !== '' &&
    !/^[A-Za-z0-9_-]{1,256}$/.test(museChallengeToken)
  ) {
    throw new Error('Invalid TOGELLO_MCP_MUSE_CHALLENGE_TOKEN')
  }
  const museChallengePath = museChallengeToken
    ? `${museChallengePrefix}${museChallengeToken}`
    : undefined
  const mcpPath = options.mcpPath ?? '/mcp'
  const ssePath = options.ssePath ?? '/sse'
  const messagePath = options.messagePath ?? '/message'
  const publicBaseUrl = trimTrailingSlash(options.publicBaseUrl)
  const oauthIssuer = trimTrailingSlash(options.oauthIssuer)
  validatePathlessOAuthIssuer(oauthIssuer)
  const protectedResourceMetadataUrl = `${publicBaseUrl}${protectedResourceMetadataPath}`
  const mcpResourceUrl = `${publicBaseUrl}${mcpPath}`
  const mcpProtectedResourceMetadataPath = `${protectedResourceMetadataPath}${mcpPath}`
  const mcpProtectedResourceMetadataUrl = `${publicBaseUrl}${mcpProtectedResourceMetadataPath}`
  const authorizationServerMetadata =
    buildAuthorizationServerMetadata(oauthIssuer)
  const authorizationServerMetadataPaths = new Set([
    authorizationServerMetadataPath,
    `${authorizationServerMetadataPath}${mcpPath}`,
  ])
  const protectedResourceMetadataByPath = new Map<
    string,
    OAuthProtectedResourceMetadata
  >([
    [
      protectedResourceMetadataPath,
      {
        resource: publicBaseUrl,
        authorization_servers: [oauthIssuer],
        scopes_supported: supportedScopes,
        bearer_methods_supported: ['header'],
      },
    ],
    [
      mcpProtectedResourceMetadataPath,
      {
        resource: mcpResourceUrl,
        authorization_servers: [oauthIssuer],
        scopes_supported: supportedScopes,
        bearer_methods_supported: ['header'],
      },
    ],
  ])
  const openaiAppsChallengeToken = options.openaiAppsChallengeToken?.trim()
  const sseSessions = new Map<string, SseSession>()
  const streamableSessions = new Map<string, StreamableSession>()

  const resolveUpstreamToken: UpstreamTokenResolver = (sessionId) => {
    if (!sessionId) {
      return undefined
    }
    return (
      streamableSessions.get(sessionId)?.upstreamToken ??
      sseSessions.get(sessionId)?.upstreamToken
    )
  }

  const modernHandler = createMcpHandler(
    ({ requestInfo }) =>
      createMcpServer({
        resolveUpstreamToken: () =>
          getUpstreamToken(
            requestInfo?.headers.get('authorization') ?? undefined,
            options.authMode,
          ),
        requireUpstreamToken: options.authMode === 'passthrough',
        oauthResourceMetadataUrl:
          options.authMode === 'passthrough'
            ? mcpProtectedResourceMetadataUrl
            : undefined,
      }),
    { legacy: 'reject', maxRequestBodySize: maxRequestBodyBytes },
  )
  const handleModernRequest = toNodeHandler(modernHandler, {
    maxRequestBodySize: maxRequestBodyBytes,
  })

  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith(museChallengePrefix)) {
        if (req.method === 'GET' && req.url === museChallengePath) {
          writeTextResponse(res, `muse-challenge=${museChallengeToken}`)
        } else {
          res.writeHead(404).end('Not found')
        }
        return
      }

      const requestUrl = new URL(
        req.url ?? '/',
        `http://${req.headers.host ?? 'localhost'}`,
      )

      if (requestUrl.pathname === openaiAppsChallengePath) {
        if (req.method === 'OPTIONS') {
          writeOptionsResponse(res)
          return
        }
        if (req.method === 'GET' && openaiAppsChallengeToken) {
          writeTextResponse(res, openaiAppsChallengeToken)
          return
        }
      }

      if (authorizationServerMetadataPaths.has(requestUrl.pathname)) {
        if (req.method === 'OPTIONS') {
          writeAuthorizationServerMetadataOptionsResponse(res)
          return
        }
        if (req.method === 'GET') {
          writeJsonResponse(res, authorizationServerMetadata)
          return
        }
      }

      const protectedResourceMetadata = protectedResourceMetadataByPath.get(
        requestUrl.pathname,
      )
      if (protectedResourceMetadata) {
        if (req.method === 'OPTIONS') {
          writeOptionsResponse(res)
          return
        }
        if (req.method === 'GET') {
          writeJsonResponse(res, protectedResourceMetadata)
          return
        }
      }

      if (requestUrl.pathname === mcpPath) {
        if (req.method === 'OPTIONS') {
          writeMcpOptionsResponse(res)
          return
        }

        writeMcpCorsHeaders(res)
        let body: unknown = null
        if (req.method === 'POST') {
          try {
            body = (await readJsonBody(req)) ?? null
          } catch (error) {
            writeJsonRpcError(
              res,
              error instanceof RequestBodyTooLargeError ? 413 : 400,
              error instanceof RequestBodyTooLargeError
                ? 'Payload too large'
                : 'Bad Request: Invalid JSON body',
            )
            return
          }
        }
        const request = await toWebRequest(req, body)
        if (!(await isLegacyRequest(request, body))) {
          const token = getUpstreamToken(
            req.headers.authorization,
            options.authMode,
          )
          if (options.authMode === 'passthrough' && !token) {
            res
              .writeHead(401, {
                'WWW-Authenticate': `Bearer resource_metadata="${mcpProtectedResourceMetadataUrl}"`,
              })
              .end('Unauthorized')
            return
          }
          await handleModernRequest(req, res, body)
          return
        }

        await handleStreamableHttpRequest({
          body,
          req,
          res,
          authMode: options.authMode,
          protectedResourceMetadataUrl: mcpProtectedResourceMetadataUrl,
          resolveUpstreamToken,
          sessions: streamableSessions,
        })
        return
      }

      if (req.method === 'GET' && requestUrl.pathname === ssePath) {
        const upstreamToken = getUpstreamToken(
          req.headers.authorization,
          options.authMode,
        )
        if (options.authMode === 'passthrough' && !upstreamToken) {
          res
            .writeHead(401, {
              'WWW-Authenticate': `Bearer resource_metadata="${protectedResourceMetadataUrl}"`,
            })
            .end('Unauthorized')
          return
        }

        const transport = new SSEServerTransport(messagePath, res)
        sseSessions.set(transport.sessionId, { transport, upstreamToken })

        const mcpServer = createMcpServer({
          resolveUpstreamToken,
          requireUpstreamToken: options.authMode === 'passthrough',
          oauthResourceMetadataUrl:
            options.authMode === 'passthrough'
              ? protectedResourceMetadataUrl
              : undefined,
        })
        let closed = false

        const keepAliveMs = options.sseKeepAliveMs
        const keepAliveTimer =
          keepAliveMs && keepAliveMs > 0
            ? setInterval(() => {
                if (!res.writableEnded) {
                  res.write(':\n\n')
                }
              }, keepAliveMs)
            : undefined

        transport.onclose = () => {
          if (closed) {
            return
          }
          closed = true
          sseSessions.delete(transport.sessionId)
          if (keepAliveTimer) {
            clearInterval(keepAliveTimer)
          }
          void mcpServer.close().catch(() => undefined)
        }

        try {
          await mcpServer.connect(transport)
        } catch (error) {
          if (!closed) {
            closed = true
            sseSessions.delete(transport.sessionId)
            if (keepAliveTimer) {
              clearInterval(keepAliveTimer)
            }
            void mcpServer.close().catch(() => undefined)
          }
          throw error
        }
        return
      }

      if (req.method === 'POST' && requestUrl.pathname === messagePath) {
        const sessionId = requestUrl.searchParams.get('sessionId')
        if (!sessionId) {
          res.writeHead(400).end('Missing sessionId')
          return
        }

        const session = sseSessions.get(sessionId)
        if (!session) {
          res.writeHead(404).end('Session not found')
          return
        }

        await session.transport.handlePostMessage(req, res)
        return
      }

      res.writeHead(404).end('Not found')
    } catch {
      console.error('Remote server error')
      if (!res.headersSent) {
        res.writeHead(500)
      }
      res.end('Internal server error')
    }
  })

  server.once('close', () => {
    void modernHandler.close()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => resolve())
  })

  console.log(
    `Remote MCP server listening on http://${options.host}:${options.port}${mcpPath}`,
  )
  return server
}

type HandleStreamableHttpRequestOptions = {
  body: unknown
  req: IncomingMessage
  res: ServerResponse
  authMode: RemoteAuthMode
  protectedResourceMetadataUrl: string
  resolveUpstreamToken: UpstreamTokenResolver
  sessions: Map<string, StreamableSession>
}

async function handleStreamableHttpRequest({
  body,
  req,
  res,
  authMode,
  protectedResourceMetadataUrl,
  resolveUpstreamToken,
  sessions,
}: HandleStreamableHttpRequestOptions): Promise<void> {
  writeMcpCorsHeaders(res)

  const sessionId = getHeaderValue(req.headers['mcp-session-id'])
  const existingSession = sessionId ? sessions.get(sessionId) : undefined
  if (existingSession) {
    await existingSession.transport.handleRequest(req, res, body)
    return
  }

  if (sessionId) {
    writeJsonRpcError(res, 404, 'Session not found')
    return
  }

  const upstreamToken = getUpstreamToken(req.headers.authorization, authMode)
  if (authMode === 'passthrough' && !upstreamToken) {
    res
      .writeHead(401, {
        'WWW-Authenticate': `Bearer resource_metadata="${protectedResourceMetadataUrl}"`,
      })
      .end('Unauthorized')
    return
  }

  if (req.method !== 'POST') {
    writeJsonRpcError(res, 405, 'Method not allowed')
    return
  }

  if (!includesInitializeRequest(body)) {
    writeJsonRpcError(
      res,
      400,
      'Bad Request: Missing or invalid initialize request',
    )
    return
  }

  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (initializedSessionId) => {
      sessions.set(initializedSessionId, {
        transport,
        upstreamToken,
        closeMcpServer: () => mcpServer.close(),
      })
    },
    onsessionclosed: async (closedSessionId) => {
      const session = sessions.get(closedSessionId)
      sessions.delete(closedSessionId)
      await session?.closeMcpServer().catch(() => undefined)
    },
  })

  const mcpServer = createMcpServer({
    resolveUpstreamToken,
    requireUpstreamToken: authMode === 'passthrough',
    oauthResourceMetadataUrl:
      authMode === 'passthrough' ? protectedResourceMetadataUrl : undefined,
  })

  transport.onclose = () => {
    const initializedSessionId = transport.sessionId
    if (initializedSessionId) {
      sessions.delete(initializedSessionId)
    }
    void mcpServer.close().catch(() => undefined)
  }

  try {
    await mcpServer.connect(transport)
    await transport.handleRequest(req, res, body)
  } catch (error) {
    const initializedSessionId = transport.sessionId
    if (initializedSessionId) {
      sessions.delete(initializedSessionId)
    }
    await mcpServer.close().catch(() => undefined)
    throw error
  }
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function validatePathlessOAuthIssuer(oauthIssuer: string): void {
  const { pathname } = new URL(oauthIssuer)
  if (pathname !== '/') {
    throw new Error(
      `Remote OAuth issuer must not include a path: ${oauthIssuer}`,
    )
  }
}

function buildAuthorizationServerMetadata(
  oauthIssuer: string,
): OAuthAuthorizationServerMetadata {
  return {
    issuer: oauthIssuer,
    authorization_endpoint: `${oauthIssuer}/oauth/authorize`,
    token_endpoint: `${oauthIssuer}/oauth/token`,
    registration_endpoint: `${oauthIssuer}/oauth/register`,
    scopes_supported: supportedScopes,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  }
}

function writeJsonResponse(
  res: ServerResponse,
  body: OAuthProtectedResourceMetadata | OAuthAuthorizationServerMetadata,
): void {
  res.writeHead(200, {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
  })
  res.end(JSON.stringify(body))
}

function writeAuthorizationServerMetadataOptionsResponse(
  res: ServerResponse,
): void {
  res.writeHead(204, authorizationServerMetadataCorsHeaders)
  res.end()
}

function writeTextResponse(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
  })
  res.end(body)
}

function writeOptionsResponse(res: ServerResponse): void {
  res.writeHead(204, {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Origin': '*',
  })
  res.end()
}

function writeMcpCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Mcp-Session-Id, mcp-session-id, Last-Event-ID, mcp-protocol-version, Mcp-Method, Mcp-Name',
  )
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Mcp-Session-Id, mcp-session-id, mcp-protocol-version',
  )
}

function writeMcpOptionsResponse(res: ServerResponse): void {
  writeMcpCorsHeaders(res)
  res.writeHead(204)
  res.end()
}

function writeJsonRpcError(
  res: ServerResponse,
  httpStatus: number,
  message: string,
): void {
  res.writeHead(httpStatus, {
    'Content-Type': 'application/json',
  })
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message,
      },
      id: null,
    }),
  )
}

function getHeaderValue(
  header: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(header)) {
    return header[0]
  }
  return header
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buffer.byteLength
    if (totalBytes > maxRequestBodyBytes) {
      req.resume()
      throw new RequestBodyTooLargeError()
    }
    chunks.push(buffer)
  }

  const rawBody = Buffer.concat(chunks).toString('utf8').trim()
  if (!rawBody) {
    return undefined
  }

  return JSON.parse(rawBody)
}

function includesInitializeRequest(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeRequest(item))
  }
  return isInitializeRequest(body)
}

class RequestBodyTooLargeError extends Error {}

function getUpstreamToken(
  authorizationHeader: string | undefined,
  authMode: RemoteAuthMode,
): string | undefined {
  if (authMode === 'env') {
    return process.env.TOGELLO_API_TOKEN
  }
  return parseBearerToken(authorizationHeader)
}
