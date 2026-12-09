export function jsonToolResponse(structuredContent) {
    return {
        structuredContent,
        content: [
            {
                type: 'text',
                text: JSON.stringify(structuredContent, null, 2),
            },
        ],
    };
}
export function errorToolResponse(message) {
    const structuredContent = {
        error: {
            message,
        },
    };
    return {
        structuredContent,
        isError: true,
        content: [
            {
                type: 'text',
                text: JSON.stringify(structuredContent, null, 2),
            },
        ],
    };
}
export function oauthScopeToolResponse(scope, resourceMetadataUrl) {
    const result = errorToolResponse(`The ${scope} scope is required. Reauthorize the Togello OAuth connection and grant ${scope}.`);
    const metadata = resourceMetadataUrl ? URL.parse(resourceMetadataUrl) : null;
    if (metadata &&
        (metadata.protocol === 'https:' || metadata.protocol === 'http:') &&
        metadata.href === resourceMetadataUrl &&
        !metadata.username &&
        !metadata.password &&
        !/[?#"\\]/.test(metadata.href)) {
        result._meta = {
            'mcp/www_authenticate': [
                `Bearer resource_metadata="${metadata.href}", error="insufficient_scope", error_description="Reauthorize Togello OAuth with ${scope}", scope="${scope}"`,
            ],
        };
    }
    return result;
}
