/**
 * The size a body may reach before the gateway stops holding it (docs/adr/0044).
 *
 * A model request and a reply are read into memory here to be masked or
 * restored, so a body that says it is small and decodes to gigabytes would let
 * a hostile vendor — or a hostile proxy — decide how much memory this process
 * spends. The cap is generous: a request that needs more than this is already
 * past what a model call carries, and a reply that does is not a reply anyone
 * reads.
 */

/** The most bytes one model request body may hold, before and after its content-coding is taken off. */
export const MAX_MODEL_BODY_BYTES = 64 * 1024 * 1024

/** The most bytes one reply may hold while it is kept for restoration. */
export const MAX_REPLY_BYTES = 64 * 1024 * 1024

/** A reply past the size the gateway holds: the reply fails downstream rather than growing here. */
export class ReplyTooLarge extends Error {
  readonly limit: number
  constructor(limit: number) {
    super(`reply is past the ${limit}-byte limit`)
    this.name = 'ReplyTooLarge'
    this.limit = limit
  }
}
