import type { CallToolResult } from '@modelcontextprotocol/server'

export function jsonToolResponse<T extends Record<string, unknown>>(
  structuredContent: T,
): CallToolResult {
  return {
    structuredContent,
    content: [
      {
        type: 'text',
        text: JSON.stringify(structuredContent, null, 2),
      },
    ],
  } as CallToolResult
}

export function errorToolResponse(message: string): CallToolResult {
  const structuredContent = {
    error: {
      message,
    },
  }

  return {
    structuredContent,
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(structuredContent, null, 2),
      },
    ],
  }
}

export function oauthScopeToolResponse(
  scope: 'gathers:read' | 'gathers:create',
  resourceMetadataUrl?: string,
): CallToolResult {
  const result = errorToolResponse(
    `The ${scope} scope is required. Reauthorize the Togello OAuth connection and grant ${scope}.`,
  )
  const metadata = resourceMetadataUrl ? URL.parse(resourceMetadataUrl) : null
  if (
    metadata &&
    (metadata.protocol === 'https:' || metadata.protocol === 'http:') &&
    metadata.href === resourceMetadataUrl &&
    !metadata.username &&
    !metadata.password &&
    !/[?#"\\]/.test(metadata.href)
  ) {
    result._meta = {
      'mcp/www_authenticate': [
        `Bearer resource_metadata="${metadata.href}", error="insufficient_scope", error_description="Reauthorize Togello OAuth with ${scope}", scope="${scope}"`,
      ],
    }
  }
  return result
}
