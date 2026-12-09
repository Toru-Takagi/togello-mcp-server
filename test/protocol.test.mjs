import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Client as LegacyClient } from 'mcp-sdk-v1/client/index.js'
import { SSEClientTransport } from 'mcp-sdk-v1/client/sse.js'
import { StdioClientTransport as LegacyStdioTransport } from 'mcp-sdk-v1/client/stdio.js'
import { StreamableHTTPClientTransport as LegacyHttpTransport } from 'mcp-sdk-v1/client/streamableHttp.js'

const baseline = JSON.parse(
  await readFile(new URL('./fixtures/v1-tools.json', import.meta.url), 'utf8'),
)
const deleteTool = JSON.parse(
  await readFile(new URL('./fixtures/delete-task.json', import.meta.url), 'utf8'),
)
const activeGathersTool = JSON.parse(
  await readFile(new URL('./fixtures/active-gathers.json', import.meta.url), 'utf8'),
)
const createSchedulingPollTool = JSON.parse(
  await readFile(new URL('./fixtures/create-scheduling-poll.json', import.meta.url), 'utf8'),
)
const expectedTools = [...baseline.tools]
expectedTools.splice(3, 0, deleteTool)
expectedTools.push(activeGathersTool, createSchedulingPollTool)
const identity = { name: 'togello-protocol-test', version: '1.0.0' }
const modernOptions = { versionNegotiation: { mode: { pin: '2026-07-28' } } }
const schedulingPollPath = '/v2/integration/gathers'
const schedulingPollInput = {
  title: 'Example planning poll',
  candidateStartDateTimes: [
    '2099-01-15T10:30:00+09:00',
    '2099-01-15T11:15:00.000+09:00',
  ],
}
const schedulingPollResult = {
  gatherUUID: '33333333-3333-4333-8333-333333333333',
  url: 'https://poll.example.test/gather/example?source=mock%2Fapi',
}

function normalizeSchema(value, root = value) {
  if (Array.isArray(value))
    return value.map((item) => normalizeSchema(item, root))
  if (value === null || typeof value !== 'object') return value
  let node = { ...value }
  if (node.$ref) {
    const { $ref, ...rest } = node
    const target = $ref
      .slice(2)
      .split('/')
      .reduce((item, key) => item[key], root)
    node = { ...target, ...rest }
  }
  if (Array.isArray(node.type) && node.type.includes('null')) {
    node.type = node.type.find((type) => type !== 'null')
    node.nullable = true
  }
  if (
    node.anyOf?.length === 2 &&
    node.anyOf.some((item) => item.type === 'null')
  ) {
    const { anyOf, ...rest } = node
    const nonNull = anyOf.find((item) => item.type !== 'null')
    node = { ...nonNull, ...rest, nullable: true }
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key]) =>
          key !== '$schema' &&
          key !== 'additionalProperties' &&
          !(key === 'pattern' && ['uuid', 'date-time'].includes(node.format)),
      )
      .map(([key, item]) => [key, normalizeSchema(item, root)]),
  )
}

function toolContract(tool) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: normalizeSchema(tool.inputSchema),
    annotations: tool.annotations,
    _meta: tool._meta,
  }
}

function resultData(result) {
  const text = JSON.parse(
    result.content.find((item) => item.type === 'text').text,
  )
  assert.deepEqual(result.structuredContent, text)
  return text
}

test(
  'protocol migration preserves transports, tool contracts and request isolation',
  { timeout: 60000 },
  async (t) => {
    const requests = []
    const api = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString()
      requests.push({
        method: req.method,
        path: req.url,
        token: req.headers.authorization,
        body: body ? JSON.parse(body) : null,
      })
      if (req.headers.authorization === 'Bearer token-A') await delay(30)
      res.setHeader('Content-Type', 'application/json')
      if (req.headers.authorization === 'Bearer invalid-token') {
        res.writeHead(401).end(JSON.stringify({ error: 'invalid token' }))
      } else if (req.url === '/v2/integration/categories') {
        res.end(
          JSON.stringify([
            { categoryUUID: null, label: req.headers.authorization },
          ]),
        )
      } else if (req.method === 'POST' && req.url === schedulingPollPath) {
        switch (req.headers.authorization) {
          case 'Bearer test-create-scope-missing':
            res.writeHead(403).end('Synthetic upstream detail')
            return
          case 'Bearer test-create-bad-request':
            res.writeHead(400).end('Synthetic upstream detail')
            return
          case 'Bearer test-create-too-large':
            res.writeHead(413).end('Synthetic upstream detail')
            return
          case 'Bearer test-create-timeout':
            return
          case 'Bearer test-create-dropped':
            req.socket.destroy()
            return
          case 'Bearer test-create-redirect':
            res.writeHead(307, { Location: schedulingPollPath }).end()
            return
          case 'Bearer test-create-server-error':
            res.writeHead(500).end('Synthetic upstream detail')
            return
          case 'Bearer test-create-unconfirmed':
            res.end(JSON.stringify({ gatherUUID: schedulingPollResult.gatherUUID }))
            return
          default:
            res.end(JSON.stringify({ ...schedulingPollResult, extra: 'ignored' }))
            return
        }
      } else if (req.method === 'GET' && req.url === schedulingPollPath) {
        if (req.headers.authorization === 'Bearer test-missing-gathers-scope') {
          res.writeHead(403).end('Synthetic upstream detail')
          return
        }
        res.end(JSON.stringify([{
          gatherUUID: '22222222-2222-4222-8222-222222222222',
          title: 'Example poll', mode: 'ADJUSTMENT',
          adjustmentStartDateTime: '2098-12-01T00:00:00Z',
          adjustmentEndDateTime: '2099-01-01T00:00:00Z',
          confirmedStartDateTime: null,
          confirmedEndDateTime: null,
          numberOfParticipants: 2,
          minNumberOfParticipants: 3,
          relationshipType: 'VIEWER',
        }]))
      } else if (req.method === 'GET') {
        res.end('[]')
      } else {
        res.end()
      }
    })
    api.listen(0, '127.0.0.1')
    await once(api, 'listening')
    const apiUrl = `http://127.0.0.1:${api.address().port}`
    const originalBase = process.env.TOGELLO_API_BASE_URL
    const originalToken = process.env.TOGELLO_API_TOKEN
    process.env.TOGELLO_API_BASE_URL = apiUrl
    process.env.TOGELLO_API_TOKEN = 'environment-token'
    const { startRemoteServer } = await import('../build/remoteServer.js')
    const server = await startRemoteServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'passthrough',
      publicBaseUrl: 'https://mcp.example.test',
      oauthIssuer: 'https://api.example.test',
      openaiAppsChallengeToken: 'test-domain-challenge',
    })
    const base = `http://127.0.0.1:${server.address().port}`
    const clients = []
    t.after(async () => {
      await Promise.all(clients.map((client) => client.close()))
      server.closeAllConnections()
      api.closeAllConnections()
      await Promise.all([
        new Promise((resolve) => server.close(resolve)),
        new Promise((resolve) => api.close(resolve)),
      ])
      if (originalBase === undefined)
        Reflect.deleteProperty(process.env, 'TOGELLO_API_BASE_URL')
      else process.env.TOGELLO_API_BASE_URL = originalBase
      if (originalToken === undefined)
        Reflect.deleteProperty(process.env, 'TOGELLO_API_TOKEN')
      else process.env.TOGELLO_API_TOKEN = originalToken
    })

    const todoUUID = '11111111-1111-4111-8111-111111111111'
    const assertActiveGathers = async (client, token) => {
      const requestCount = requests.length
      const result = await client.callTool({ name: 'list-active-scheduling-polls', arguments: {} })
      assert.notEqual(result.isError, true)
      assert.equal(result._meta?.['mcp/www_authenticate'], undefined)
      const { gathers } = resultData(result)
      assert.equal(gathers.length, 1)
      assert.deepEqual(gathers[0], {
        gatherUUID: '22222222-2222-4222-8222-222222222222',
        title: 'Example poll',
        mode: 'ADJUSTMENT',
        adjustmentStartDateTime: '2098-12-01T00:00:00Z',
        adjustmentEndDateTime: '2099-01-01T00:00:00Z',
        confirmedStartDateTime: null,
        confirmedEndDateTime: null,
        numberOfParticipants: 2,
        minNumberOfParticipants: 3,
        relationshipType: 'VIEWER',
      })
      const authorization = `Bearer ${token}`
      const calls = requests.slice(requestCount).filter((request) => request.token === authorization)
      assert.deepEqual(calls, [{
        method: 'GET', path: '/v2/integration/gathers', token: authorization, body: null,
      }])
    }
    const assertDeletion = async (client, token) => {
      const result = await client.callTool({
        name: 'delete-task',
        arguments: { todoUUID },
      })
      assert.notEqual(result.isError, true)
      assert.deepEqual(resultData(result), { todoUUID, deleted: true })
      assert.deepEqual(requests.at(-1), {
        method: 'DELETE',
        path: `/v2/integration/todo/${todoUUID}`,
        token: `Bearer ${token}`,
        body: null,
      })
    }
    const callCreateSchedulingPoll = (client, args = schedulingPollInput) =>
      client.callTool({ name: createSchedulingPollTool.name, arguments: args })

    const assertCreateSchedulingPoll = async (client, token) => {
      const before = requests.length
      const result = await callCreateSchedulingPoll(client, {
        ...schedulingPollInput,
        title: '  Example planning poll \n',
      })
      assert.notEqual(result.isError, true)
      assert.deepEqual(resultData(result), schedulingPollResult)
      assert.deepEqual(requests.slice(before), [{
        method: 'POST',
        path: schedulingPollPath,
        token: 'Bearer ' + token,
        body: schedulingPollInput,
      }])
    }
    const captured = []
    const connectModern = async (token, extraHeaders = {}) => {
      const client = new Client(identity, modernOptions)
      clients.push(client)
      const transport = new StreamableHTTPClientTransport(
        new URL(`${base}/mcp`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
          },
          fetch: async (input, init) => {
            if (init?.body)
              captured.push({
                body: JSON.parse(init.body),
                headers: Object.fromEntries(new Headers(init.headers)),
              })
            const response = await fetch(input, init)
            assert.equal(response.headers.get('mcp-session-id'), null)
            return response
          },
        },
      )
      await client.connect(transport)
      assert.equal(client.getProtocolEra(), 'modern')
      return client
    }
    const modern = await connectModern('token-A')
    const legacyTransport = new LegacyHttpTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer legacy-token' } },
    })
    const legacy = new LegacyClient(identity)
    clients.push(legacy)
    await legacy.connect(legacyTransport)

    await t.test(
      'modern HTTP and SDK v1 HTTP preserve existing tool contracts and create scheduling polls',
      async () => {
        assert.equal(typeof legacyTransport.sessionId, 'string')
        for (const client of [modern, legacy]) {
          const tools = await client.listTools()
          assert.deepEqual(
            tools.tools.map(toolContract),
            expectedTools.map(toolContract),
          )
          await assertDeletion(client, client === modern ? 'token-A' : 'legacy-token')
          await assertActiveGathers(client, client === modern ? 'token-A' : 'legacy-token')
          await assertCreateSchedulingPoll(client, client === modern ? 'token-A' : 'legacy-token')
          const read = await client.callTool({
            name: 'get-todo-category-list',
            arguments: {},
          })
          const expected =
            client === modern ? 'Bearer token-A' : 'Bearer legacy-token'
          assert.equal(resultData(read).categories[0].label, expected)
          const write = await client.callTool({
            name: 'create-task',
            arguments: { taskName: 'migration task', status: 'TODO' },
          })
          assert.equal(resultData(write).created, true)
          assert.deepEqual(requests.at(-1), {
            method: 'POST',
            path: '/v2/integration/todo',
            token: expected,
            body: { label: 'migration task', status: 'TODO' },
          })
        }
        const listRequest = captured.find((entry) => entry.body.method === 'tools/list')
        const response = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: listRequest.headers,
          body: JSON.stringify(listRequest.body),
        })
        assert.equal(response.status, 200)
        const { result } = await response.json()
        assert.deepEqual(
          result.tools.filter((tool) => tool._meta?.securitySchemes).map(toolContract),
          [activeGathersTool, createSchedulingPollTool].map(toolContract),
        )
      },
    )

    await t.test(
      'concurrent modern requests use only their own tokens, including with a legacy session ID',
      async () => {
        const other = await connectModern('token-B', {
          'Mcp-Session-Id': legacyTransport.sessionId,
        })
        const deleteResults = await Promise.all([modern, other].map((client) => client.callTool({
          name: 'delete-task', arguments: { todoUUID },
        })))
        for (const result of deleteResults) assert.equal(resultData(result).deleted, true)
        assert.deepEqual(requests.slice(-2).map((request) => request.token).sort(), ['Bearer token-A', 'Bearer token-B'])
        const [a, b] = await Promise.all(
          [modern, other].map((client) =>
            client.callTool({ name: 'get-todo-category-list', arguments: {} }),
          ),
        )
        assert.equal(resultData(a).categories[0].label, 'Bearer token-A')
        assert.equal(resultData(b).categories[0].label, 'Bearer token-B')
        const call = captured.find(
          (entry) =>
            entry.body.method === 'tools/call' &&
            entry.body.params.name === 'get-todo-category-list',
        )
        const post = (headers) =>
          fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { ...call.headers, ...headers },
            body: JSON.stringify(call.body),
          })
        const changed = await post({ authorization: 'Bearer rotated-token' })
        assert.equal(changed.status, 200)
        assert.equal(
          (await changed.json()).result.content[0].text.includes(
            'Bearer rotated-token',
          ),
          true,
        )
        for (const token of ['', 'Basic invalid', 'Bearer ']) {
          const before = requests.length
          const missing = await post({
            authorization: token,
            'mcp-session-id': legacyTransport.sessionId,
          })
          assert.equal(missing.status, 401)
          assert.equal(
            missing.headers.get('www-authenticate'),
            'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
          )
          assert.equal(requests.length, before)
          await missing.body.cancel()
        }
        assert.equal(
          requests.some(
            (request) => request.token === 'Bearer environment-token',
          ),
          false,
        )
      },
    )

    await Promise.all([
      assertActiveGathers(modern, 'token-A'),
      assertActiveGathers(legacy, 'legacy-token'),
    ])

    await t.test('gathers scope errors carry a bounded OAuth challenge', async () => {
      const token = 'test-missing-gathers-scope'
      const modernClient = await connectModern(token)
      const legacyClient = new LegacyClient(identity)
      clients.push(legacyClient)
      await legacyClient.connect(new LegacyHttpTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }))
      for (const client of [modernClient, legacyClient]) {
        const before = requests.length
        const result = await client.callTool({ name: 'list-active-scheduling-polls', arguments: {} })
        assert.equal(result.isError, true)
        assert.deepEqual(resultData(result), { error: {
          message: 'The gathers:read scope is required. Reauthorize the Togello OAuth connection and grant gathers:read.',
        } })
        assert.deepEqual(result._meta?.['mcp/www_authenticate'], [
          'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", error_description="Reauthorize Togello OAuth with gathers:read", scope="gathers:read"',
        ])
        assert.equal(JSON.stringify(result).includes(token), false)
        assert.equal(JSON.stringify(result).includes('Synthetic upstream detail'), false)
        assert.deepEqual(requests.slice(before), [{
          method: 'GET', path: '/v2/integration/gathers', token: `Bearer ${token}`, body: null,
        }])
      }
      const otherTool = await modernClient.callTool({ name: 'get-todo-category-list', arguments: {} })
      assert.notEqual(otherTool.isError, true)
      assert.equal(otherTool._meta?.['mcp/www_authenticate'], undefined)
    })

    await t.test('scheduling poll input is validated before writing', async () => {
      const candidate = schedulingPollInput.candidateStartDateTimes[0]
      const invalidTimes = [
        '2099-01-15T10:30:00',
        '2099-01-15T10:30+09:00',
        '2099-01-15T10:30:01+09:00',
        '2099-01-15T10:30:00.00001Z',
        '2099-02-29T10:30:00Z',
        '2099-01-15T24:00:00Z',
        '2099-01-15T10:30:00+24:00',
      ]
      const validCandidates = Array.from({ length: 100 }, (_, minute) =>
        new Date(Date.UTC(2099, 0, 15, 0, minute)).toISOString(),
      )
      const before = requests.length
      for (const args of [
        {},
        { ...schedulingPollInput, title: ' \n ' },
        { ...schedulingPollInput, title: '会'.repeat(101) },
        { ...schedulingPollInput, additional: true },
        { ...schedulingPollInput, candidateStartDateTimes: [] },
        { ...schedulingPollInput, candidateStartDateTimes: [...validCandidates, candidate] },
        { ...schedulingPollInput, candidateStartDateTimes: [candidate, candidate] },
        { ...schedulingPollInput, candidateStartDateTimes: [candidate, '2099-01-15T01:30:00Z'] },
        ...invalidTimes.map((value) => ({
          ...schedulingPollInput, candidateStartDateTimes: [value],
        })),
      ]) {
        const result = await callCreateSchedulingPoll(modern, args)
        assert.equal(result.isError, true, JSON.stringify(args))
      }
      assert.equal(requests.length, before)

      const title = '📅'.repeat(100)
      const maxInput = { title, candidateStartDateTimes: validCandidates }
      const maxResult = await callCreateSchedulingPoll(modern, maxInput)
      assert.notEqual(maxResult.isError, true)
      assert.deepEqual(requests.at(-1).body, maxInput)

      const minInput = { title: '会', candidateStartDateTimes: [candidate] }
      const minResult = await callCreateSchedulingPoll(modern, minInput)
      assert.notEqual(minResult.isError, true)
      assert.deepEqual(requests.at(-1).body, minInput)
    })

    await t.test('scheduling poll rejection reports the relevant error and create scope', async () => {
      for (const [token, message] of [
        ['test-create-bad-request', /rejected.*input/i],
        ['invalid-token', /valid Togello OAuth access token with gathers:create/i],
        ['test-create-scope-missing', /reauthorize.*grant gathers:create/i],
        ['test-create-too-large', /request was too large/i],
      ]) {
        const client = await connectModern(token)
        const before = requests.length
        const result = await callCreateSchedulingPoll(client)
        assert.equal(result.isError, true)
        assert.match(resultData(result).error.message, message)
        assert.equal(JSON.stringify(result).includes('Synthetic upstream detail'), false)
        const expectedChallenge = token === 'test-create-scope-missing'
          ? ['Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", error_description="Reauthorize Togello OAuth with gathers:create", scope="gathers:create"']
          : undefined
        assert.deepEqual(result._meta?.['mcp/www_authenticate'], expectedChallenge)
        assert.deepEqual(requests.slice(before), [{
          method: 'POST', path: schedulingPollPath, token: 'Bearer ' + token, body: schedulingPollInput,
        }])
      }
    })

    await t.test('unconfirmed scheduling poll creation never retries the POST', async () => {
      for (const token of [
        'test-create-dropped',
        'test-create-redirect',
        'test-create-server-error',
        'test-create-unconfirmed',
        'test-create-timeout',
      ]) {
        const client = await connectModern(token)
        const before = requests.length
        const result = await callCreateSchedulingPoll(client)
        assert.equal(result.isError, true)
        assert.deepEqual(resultData(result), { error: {
          message: 'Could not confirm whether Togello created the scheduling poll. Check Togello for the poll before trying again.',
        } })
        assert.deepEqual(requests.slice(before), [{
          method: 'POST', path: schedulingPollPath, token: 'Bearer ' + token, body: schedulingPollInput,
        }])
      }
    })

    await t.test(
      'modern protocol errors cannot fall back to a legacy session',
      async () => {
        const call = captured.find(
          (entry) => entry.body.method === 'tools/call',
        )
        for (const change of [
          { headers: { 'mcp-method': 'tools/list' }, code: -32020 },
          { headers: { 'mcp-name': 'wrong-tool' }, code: -32020 },
          { headers: { 'mcp-protocol-version': '' }, code: -32020 },
          {
            body: { jsonrpc: '2.0', id: 9, method: 'tools/list' },
            code: -32602,
          },
        ]) {
          const before = requests.length
          const response = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
              ...call.headers,
              'mcp-session-id': legacyTransport.sessionId,
              ...change.headers,
            },
            body: JSON.stringify(change.body ?? call.body),
          })
          assert.equal(response.status, 400)
          assert.equal((await response.json()).error.code, change.code)
          assert.equal(requests.length, before)
        }
      },
    )

    await t.test(
      'input validation and errors preserve tool behavior',
      async () => {
        for (const client of [modern, legacy]) {
          for (const args of [0, -1, 301, 1.5, '10']) {
            const before = requests.length
            const result = await client.callTool({
              name: 'get-activity-log-list',
              arguments: { limit: args },
            })
            assert.equal(result.isError, true)
            assert.equal(requests.length, before)
          }
          for (const arguments_ of [{}, { todoUUID: 'invalid' }, { todoUUID: null }, { todoUUID, taskName: 'extra' }]) {
            const before = requests.length
            const result = await client.callTool({ name: 'delete-task', arguments: arguments_ })
            assert.equal(result.isError, true)
            assert.equal(requests.length, before)
          }
          const invalid = await client.callTool({
            name: 'update-task',
            arguments: { todoUUID: 'invalid' },
          })
          assert.equal(invalid.isError, true)
          for (const date of [
            '2026-02-30T12:00:00Z',
            '2026-10-02',
            'invalid',
          ]) {
            const before = requests.length
            const result = await client.callTool({
              name: 'get-tasks-list',
              arguments: { completedStartDate: date },
            })
            assert.equal(result.isError, true)
            assert.equal(requests.length, before)
          }
          const compatibleUuid = '12345678-1234-0234-0234-123456789abc'
          const update = await client.callTool({
            name: 'update-task',
            arguments: { todoUUID: compatibleUuid, categoryUUID: null },
          })
          assert.notEqual(update.isError, true)
          assert.equal(requests.at(-1).body.categoryUUID, null)
          const completed = await client.callTool({
            name: 'get-tasks-list',
            arguments: {
              completionStatus: 'COMPLETED',
              completedStartDate: '2026-10-01T01:02Z',
              completedEndDate: '2026-10-02T01:02:03+0900',
            },
          })
          assert.notEqual(completed.isError, true)
        }
        const invalidClient = await connectModern('invalid-token')
        const deletionFailure = await invalidClient.callTool({ name: 'delete-task', arguments: { todoUUID } })
        assert.equal(deletionFailure.isError, true)
        assert.deepEqual(resultData(deletionFailure), { error: { message: 'Error deleting task' } })
        const failure = await invalidClient.callTool({
          name: 'create-task',
          arguments: { taskName: 'rejected' },
        })
        assert.equal(failure.isError, true)
        assert.equal(resultData(failure).error.message, 'Error creating task')
      },
    )

    await t.test(
      'stdio supports modern and SDK v1 clients with the same tools and read/write behavior',
      async () => {
        for (const [ClientType, TransportType, options] of [
          [Client, StdioClientTransport, modernOptions],
          [LegacyClient, LegacyStdioTransport, undefined],
        ]) {
          const client = new ClientType(identity, options)
          clients.push(client)
          await client.connect(
            new TransportType({
              command: process.execPath,
              args: [new URL('../build/index.js', import.meta.url).pathname],
              env: {
                TOGELLO_API_BASE_URL: apiUrl,
                TOGELLO_API_TOKEN: 'stdio-token',
              },
            }),
          )
          assert.deepEqual(
            (await client.listTools()).tools.map(toolContract),
            expectedTools.map(toolContract),
          )
          const read = await client.callTool({
            name: 'get-todo-category-list',
            arguments: {},
          })
          assert.equal(
            resultData(read).categories[0].label,
            'Bearer stdio-token',
          )
          const write = await client.callTool({
            name: 'create-task',
            arguments: { taskName: 'stdio task' },
          })
          assert.equal(resultData(write).created, true)
          await assertDeletion(client, 'stdio-token')
          await assertActiveGathers(client, 'stdio-token')
          await assertCreateSchedulingPoll(client, 'stdio-token')
          await client.close()
        }
      },
    )

    await t.test(
      'SDK v1 SSE client can initialize, list, read and write through /message',
      async () => {
        const client = new LegacyClient(identity)
        clients.push(client)
        const headers = { Authorization: 'Bearer sse-token' }
        await client.connect(
          new SSEClientTransport(new URL(`${base}/sse`), {
            requestInit: { headers },
            eventSourceInit: {
              fetch: (input, init) =>
                fetch(input, {
                  ...init,
                  headers: { ...init.headers, ...headers },
                }),
            },
          }),
        )
        assert.deepEqual(
          (await client.listTools()).tools.map(toolContract),
          expectedTools.map(toolContract),
        )
        const read = await client.callTool({
          name: 'get-todo-category-list',
          arguments: {},
        })
        assert.equal(resultData(read).categories[0].label, 'Bearer sse-token')
        const write = await client.callTool({
          name: 'create-task',
          arguments: { taskName: 'SSE task' },
        })
        assert.equal(resultData(write).created, true)
        await assertDeletion(client, 'sse-token')
        await assertActiveGathers(client, 'sse-token')
        await assertCreateSchedulingPoll(client, 'sse-token')
        await client.close()
      },
    )

    await t.test(
      'env mode uses its configured token for modern requests',
      async () => {
        const shared = await startRemoteServer({
          host: '127.0.0.1',
          port: 0,
          authMode: 'env',
          publicBaseUrl: 'https://mcp.example.test',
          oauthIssuer: 'https://api.example.test',
        })
        const client = new Client(identity, modernOptions)
        try {
          await client.connect(
            new StreamableHTTPClientTransport(
              new URL(`http://127.0.0.1:${shared.address().port}/mcp`),
            ),
          )
          const result = await client.callTool({
            name: 'get-todo-category-list',
            arguments: {},
          })
          assert.equal(
            resultData(result).categories[0].label,
            'Bearer environment-token',
          )
        } finally {
          await client.close()
          shared.closeAllConnections()
          await new Promise((resolve) => shared.close(resolve))
        }
      },
    )

    await t.test(
      'body limit, malformed JSON, CORS and metadata remain available',
      async () => {
        for (const headers of [{}, { 'MCP-Protocol-Version': '2026-07-28' }]) {
          const response = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer token-A',
              ...headers,
            },
            body: JSON.stringify({ data: 'x'.repeat(1_000_001) }),
          })
          assert.equal(response.status, 413)
          await response.body.cancel()
        }
        const malformed = await fetch(`${base}/mcp`, {
          method: 'POST',
          body: '{',
          headers: { 'Content-Type': 'application/json' },
        })
        assert.equal(malformed.status, 400)
        await malformed.body.cancel()
        const preflight = await fetch(`${base}/mcp`, { method: 'OPTIONS' })
        assert.equal(preflight.status, 204)
        const allowed = preflight.headers
          .get('access-control-allow-headers')
          .toLowerCase()
        for (const header of [
          'authorization',
          'mcp-protocol-version',
          'mcp-method',
          'mcp-name',
        ])
          assert.ok(allowed.includes(header))
        const expectedScopes = [
          'offline_access', 'tasks:read', 'tasks:write', 'activity:read',
          'activity:write', 'calendar:read', 'gathers:read', 'gathers:create',
        ]
        for (const suffix of ['', '/mcp']) {
          const metadata = await (
            await fetch(`${base}/.well-known/oauth-protected-resource${suffix}`)
          ).json()
          assert.equal(metadata.resource, `https://mcp.example.test${suffix}`)
          assert.deepEqual(metadata.authorization_servers, [
            'https://api.example.test',
          ])
          assert.deepEqual(metadata.scopes_supported, expectedScopes)
          const issuer = await (
            await fetch(`${base}/.well-known/oauth-authorization-server${suffix}`)
          ).json()
          assert.equal(issuer.issuer, 'https://api.example.test')
          assert.deepEqual(issuer.scopes_supported, expectedScopes)
        }
        assert.equal(
          await (
            await fetch(`${base}/.well-known/openai-apps-challenge`)
          ).text(),
          'test-domain-challenge',
        )
      },
    )

    await t.test(
      'legacy HTTP GET and DELETE preserve session lifecycle and permit reconnection',
      async () => {
        const controller = new AbortController()
        const stream = await fetch(`${base}/mcp`, {
          headers: {
            Accept: 'text/event-stream',
            'Mcp-Session-Id': legacyTransport.sessionId,
          },
          signal: controller.signal,
        })
        assert.equal(stream.status, 409)
        controller.abort()
        await stream.body.cancel().catch(() => undefined)
        const sessionId = legacyTransport.sessionId
        await legacyTransport.terminateSession()
        const stale = await fetch(`${base}/mcp`, {
          headers: { 'Mcp-Session-Id': sessionId },
        })
        assert.equal(stale.status, 404)
        await stale.body.cancel()
        const next = new LegacyClient(identity)
        clients.push(next)
        await next.connect(
          new LegacyHttpTransport(new URL(`${base}/mcp`), {
            requestInit: {
              headers: { Authorization: 'Bearer reconnect-token' },
            },
          }),
        )
        assert.equal((await next.listTools()).tools.length, expectedTools.length)
      },
    )
  },
)
