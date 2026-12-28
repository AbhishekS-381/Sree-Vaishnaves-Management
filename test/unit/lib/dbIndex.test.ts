import { describe, it, expect, vi, beforeEach } from 'vitest'

describe('db/index.ts — postgres-js driver initialization', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.resetModules()
    process.env = { ...originalEnv }
  })

  it('throws error when DATABASE_URL is missing', async () => {
    delete process.env.DATABASE_URL

    await expect(async () => {
      await import('../../../db/index')
    }).rejects.toThrow('[db] DATABASE_URL is not set')
  })

  it('initializes postgres client when valid DATABASE_URL is provided', async () => {
    process.env.DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/testdb'

    const dbModule = await import('../../../db/index')
    expect(dbModule.db).toBeDefined()
    expect(typeof dbModule.db.select).toBe('function')
  })

  it('disables SSL for private *.railway.internal URLs even with sslmode=require', async () => {
    const postgresMock = vi.fn(() => ({}))
    vi.doMock('postgres', () => ({ default: postgresMock }))
    vi.doMock('drizzle-orm/postgres-js', () => ({ drizzle: vi.fn(() => ({ select: vi.fn() })) }))
    const g = globalThis as unknown as { conn?: unknown; db?: unknown }
    delete g.conn
    delete g.db

    process.env.DATABASE_URL = 'postgresql://postgres:pass@postgres.railway.internal:5432/railway?sslmode=require'
    await import('../../../db/index')

    expect(postgresMock).toHaveBeenCalledWith(
      process.env.DATABASE_URL,
      expect.objectContaining({
        ssl: false,
        max: 10,
        idle_timeout: 60,
        max_lifetime: 1800,
        connect_timeout: 5,
        prepare: false,
      })
    )

    vi.doUnmock('postgres')
    vi.doUnmock('drizzle-orm/postgres-js')
    delete g.conn
    delete g.db
  })

  it('enables SSL require when public DATABASE_URL includes sslmode=require', async () => {
    const postgresMock = vi.fn(() => ({}))
    vi.doMock('postgres', () => ({ default: postgresMock }))
    vi.doMock('drizzle-orm/postgres-js', () => ({ drizzle: vi.fn(() => ({ select: vi.fn() })) }))
    const g = globalThis as unknown as { conn?: unknown; db?: unknown }
    delete g.conn
    delete g.db

    process.env.DATABASE_URL = 'postgresql://postgres:pass@public.proxy.rlwy.net:5432/railway?sslmode=require'
    await import('../../../db/index')

    expect(postgresMock).toHaveBeenCalledWith(
      process.env.DATABASE_URL,
      expect.objectContaining({ ssl: 'require' })
    )

    vi.doUnmock('postgres')
    vi.doUnmock('drizzle-orm/postgres-js')
    delete g.conn
    delete g.db
  })
})

