/**
 * Helpers the suites share: a local origin, the state directory variable, and
 * closing a server. Each helper keeps the shape the suites already used, so a
 * test reads the same with or without it, and one place owns the await that a
 * server's close takes.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One request as a local origin saw it. */
export interface OriginRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
  raw: Buffer
}

/** Answers one request; the default answers JSON `{}`. */
export type OriginReply = (seen: OriginRequest, res: ServerResponse) => unknown

export interface Origin {
  /** The base URL, without a trailing slash or a path: a test adds its own. */
  url: string
  /** Every request, in the order the origin finished reading it. */
  seen: OriginRequest[]
  close: () => Promise<void>
}

/**
 * A local origin on a free loopback port that records each request and answers
 * with `reply`. Replies are sent by the suite, because what a request should
 * get back is what half a test is about; the default keeps the JSON shape the
 * gateway parses.
 */
export async function origin(
  reply: OriginReply = (_seen, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  },
): Promise<Origin> {
  const seen: OriginRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      const request: OriginRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw.toString('utf8'), raw }
      seen.push(request)
      void reply(request, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, seen, close: () => closeServer(server) }
}

/**
 * Closes a server and every connection it still holds. `server.close` only
 * takes a callback, and it waits for each connection to end on its own: a test
 * that aborted a reply leaves undici's pooled keep-alive socket open, and an
 * idle pooled socket never ends, so teardown would wait for the runner's
 * timeout instead of returning. Dropping the connections first makes teardown
 * the same on a fast machine and a loaded one. (The suite that aborts replies
 * has always done this; a shared helper should not depend on which suite it is.)
 */
export function closeServer(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise<void>((resolve) => server.close(() => resolve()))
}

/** A fresh temporary state directory, already set for the test. */
export interface TempStateHome {
  home: string
  /** Puts DSH_PRIVACY_GATEWAY_HOME back, then removes the directory. */
  restore: () => void
}

/**
 * Points the plugin's state directory at a new temporary directory, the way a
 * suite does before it applies the plugin, and hands back the finally step.
 * `remove` carries the retry a test needs while a record file may still close.
 */
export function tempStateHome(prefix: string, remove: { maxRetries?: number; retryDelay?: number } = {}): TempStateHome {
  const home = mkdtempSync(join(tmpdir(), prefix))
  const restore = useStateHome(home)
  return {
    home,
    restore: () => {
      restore()
      rmSync(home, { recursive: true, force: true, ...remove })
    },
  }
}

/** Sets DSH_PRIVACY_GATEWAY_HOME and returns the step that puts the variable back. */
export function useStateHome(home: string): () => void {
  const saved = process.env.DSH_PRIVACY_GATEWAY_HOME
  process.env.DSH_PRIVACY_GATEWAY_HOME = home
  return () => restoreStateHome(saved)
}

/** Clears DSH_PRIVACY_GATEWAY_HOME and returns the step that puts the variable back. */
export function clearStateHome(): () => void {
  const saved = process.env.DSH_PRIVACY_GATEWAY_HOME
  delete process.env.DSH_PRIVACY_GATEWAY_HOME
  return () => restoreStateHome(saved)
}

/** The one way a suite puts the variable back: a variable that was unset stays unset. */
function restoreStateHome(saved: string | undefined): void {
  if (saved === undefined) delete process.env.DSH_PRIVACY_GATEWAY_HOME
  else process.env.DSH_PRIVACY_GATEWAY_HOME = saved
}
