import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it } from 'vitest'
import * as Connection from '../src/index.ts'
import type { ConnectionConfig } from '../src/types.ts'

async function withLoopback(
  config: Pick<ConnectionConfig, 'browserAuth'>,
  check: (ctx: Context, origin: string) => Promise<void>,
): Promise<void> {
  const ctx = new Context()
  try {
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(Connection, config)
    await check(ctx, ctx.webServer.getOrigin())
  } finally {
    await ctx.fiber.dispose()
  }
}

describe('external browser authentication', () => {
  it('serves the trusted loopback index and API without a cookie', async () => {
    await withLoopback({ browserAuth: 'external' }, async (ctx, origin) => {
      ctx.webServer.register({
        kind: 'exact',
        path: '/',
        handler(_request, response, peer) {
          response.end(peer?.principal.kind)
        },
      })
      const headers = { host: new URL(origin).host }
      expect(await (await fetch(origin)).text()).toBe('owner')
      expect(ctx.connection.admit({ headers })).toMatchObject({ peer: { principal: { kind: 'owner' } } })
      expect(ctx.connection.admit({
        headers: { host: 'foreign.invalid', origin: 'http://foreign.invalid' },
      })).toEqual({ rejection: 403 })
      expect(ctx.connection.admit({
        headers: { ...headers, origin: 'http://foreign.invalid' },
      })).toEqual({ rejection: 403 })
    })
  })

  it('refuses to exchange a launch token in external mode', async () => {
    await withLoopback({ browserAuth: 'external' }, async (_ctx, origin) => {
      const response = await fetch(new URL('/connect?token=fake', origin))
      expect(response.status).toBe(401)
      expect(await response.text()).toBe('unauthorized')
    })
  })

  it('requires a credential in the default mode', async () => {
    await withLoopback({}, async (ctx, origin) => {
      expect(ctx.connection.admit({ headers: { host: new URL(origin).host } })).toEqual({ rejection: 401 })
    })
  })
})
