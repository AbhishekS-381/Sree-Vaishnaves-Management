import { describe, it, expect, vi, beforeEach } from 'vitest'

const executeMock = vi.fn()

vi.mock('@/lib/db', () => ({
  db: {
    execute: executeMock,
  },
}))

describe('GET /api/health', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 200 with ok status and ISO timestamp when database ping succeeds', async () => {
    executeMock.mockResolvedValueOnce([{ '?column?': 1 }])
    const { GET } = await import('@/app/api/health/route')

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.status).toBe('ok')
    expect(typeof body.ts).toBe('string')
    expect(Number.isNaN(Date.parse(body.ts))).toBe(false)
    expect(executeMock).toHaveBeenCalledTimes(1)
  })

  it('returns 503 with error status when database ping fails', async () => {
    executeMock.mockRejectedValueOnce(new Error('connection refused'))
    const { GET } = await import('@/app/api/health/route')

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(503)
    expect(body).toEqual({ status: 'error', reason: 'db' })
    expect(executeMock).toHaveBeenCalledTimes(1)
  })
})
