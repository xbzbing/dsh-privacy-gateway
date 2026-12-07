/**
 * What a request fails with when this gateway keeps it here (docs/adr/0005),
 * and the code an egress request that would not be sent fails with
 * (docs/adr/0042).
 */

/** The error a request fails with when masking throws: it is not sent (docs/adr/0005). */
export class PrivacyGatewayError extends Error {
  /** DSH_PRIVACY_GATEWAY_FAIL_CLOSED when masking failed, DSH_PRIVACY_GATEWAY_BLOCKED when a block action stopped the request. */
  readonly code: string
  constructor(message: string, options?: { cause?: unknown }, code = 'DSH_PRIVACY_GATEWAY_FAIL_CLOSED') {
    super(`dsh-privacy-gateway: ${message}`, options)
    this.code = code
    this.name = 'PrivacyGatewayError'
  }
}

/** The code an egress request this gateway would not send fails with (docs/adr/0042). */
export const EGRESS_CODE = 'DSH_PRIVACY_GATEWAY_EGRESS'
