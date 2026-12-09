import { getUpstreamToken } from './upstreamTokenContext.js'

const API_BASE_URL =
  process.env.TOGELLO_API_BASE_URL ?? 'https://togello.api.toru-takagi.dev'

type FetchServerProps = {
  path: string
}

type PostServerProps<T> = FetchServerProps & {
  body: T
}

type PostJsonProps<T> = PostServerProps<T> &
  Pick<RequestInit, 'redirect' | 'signal'>

type HttpClient = {
  fetchURL: <T>(props: FetchServerProps) => Promise<T>
  postJson: <T, U>(props: PostJsonProps<U>) => Promise<T>
  putJson: <T, U>(props: PostServerProps<U>) => Promise<T>
  delete: (props: FetchServerProps) => Promise<void>
}

export class HttpStatusError extends Error {
  constructor(public readonly status: number) {
    super(`response status: ${status}`)
  }
}

export class MissingApiTokenError extends Error {}

function getApiTokenOrThrow(): string {
  const token = getUpstreamToken() ?? process.env.TOGELLO_API_TOKEN
  if (!token) {
    throw new MissingApiTokenError(
      'API token not available from upstream context or TOGELLO_API_TOKEN environment variable',
    )
  }
  return token
}

export const httpClient: HttpClient = {
  delete: async ({ path }: FetchServerProps): Promise<void> => {
    const token = getApiTokenOrThrow()
    const response = await fetch(`${API_BASE_URL}${path}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })
    if (!response.ok) {
      throw new Error(`response status: ${response.status}`)
    }
    await response.arrayBuffer()
  },
  fetchURL: async <T>({ path }: FetchServerProps): Promise<T> => {
    const token = getApiTokenOrThrow()

    const url = `${API_BASE_URL}${path}`
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    })
    if (!response.ok) {
      throw new HttpStatusError(response.status)
    }

    return (await response.json()) as T
  },

  postJson: async <T, U>({
    path,
    body,
    redirect,
    signal,
  }: PostJsonProps<U>): Promise<T> => {
    const token = getApiTokenOrThrow()

    const url = `${API_BASE_URL}${path}`
    const response = await fetch(url, {
      method: 'POST',
      redirect,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      throw new HttpStatusError(response.status)
    }

    // 空レスポンスの堅牢な処理
    const text = await response.text()
    if (!text || text.trim() === '') {
      return undefined as T
    }
    return JSON.parse(text) as T
  },

  putJson: async <T, U>({ path, body }: PostServerProps<U>): Promise<T> => {
    const token = getApiTokenOrThrow()

    const url = `${API_BASE_URL}${path}`
    const bodyString = body !== null ? JSON.stringify(body) : '{}'
    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: bodyString,
    })
    if (!response.ok) {
      throw new Error(`response status: ${response.status}`)
    }

    // 空レスポンスの堅牢な処理
    const text = await response.text()
    if (!text || text.trim() === '') {
      return undefined as T
    }
    return JSON.parse(text) as T
  },
}
