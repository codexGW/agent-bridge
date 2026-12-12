// Layer 0. Shared by the extension, native host and MCP server.
export const PROTOCOL_VERSION = 1

export const ERRORS = Object.freeze({
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  INVALID_REQUEST: 'INVALID_REQUEST',
  DISCONNECTED: 'DISCONNECTED',
  TIMEOUT: 'TIMEOUT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
})
