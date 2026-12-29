import { describe, it, expect, vi, beforeEach } from 'vitest'
import SettingsPage from '@/app/management/settings/page'
import * as auth from '@/app/actions/auth'
import { redirect } from 'next/navigation'

const { mockDb, mockWhereCalls } = vi.hoisted(() => {
  const whereCalls: Array<{ table: string; cond: unknown }> = []
  const mock: any = {
    select: vi.fn(() => ({
      from: vi.fn((table?: any) => {
        const filtered: any[] = []
        const builder: any = {
          where: vi.fn((cond?: unknown) => {
            whereCalls.push({ table: table?.tableName, cond })
            return builder
          }),
          limit: vi.fn(() => Promise.resolve(filtered)),
          catch: (cb: any) => Promise.resolve(filtered).catch(cb),
          then: (res: any, rej: any) => Promise.resolve(filtered).then(res, rej),
        }
        return builder
      }),
    })),
  }
  return { mockDb: mock, mockWhereCalls: whereCalls }
})

vi.mock('@/lib/db', () => ({
  db: mockDb,
  roles: { tableName: 'roles', isActive: { name: 'is_active' } },
  departments: { tableName: 'departments', isActive: { name: 'is_active' } },
  categories: { tableName: 'categories', isActive: { name: 'is_active' } },
  users: { tableName: 'users', id: { name: 'id' }, name: { name: 'name' }, role: { name: 'role' }, branchId: { name: 'branch_id' }, isActive: { name: 'is_active' }, deletedAt: { name: 'deleted_at' } },
  branches: { tableName: 'branches', isActive: { name: 'is_active' }, deletedAt: { name: 'deleted_at' } },
  config: { tableName: 'config' },
}))

vi.mock('@/app/actions/auth', () => ({
  getSession: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
}))

vi.mock('@/app/management/settings/SettingsClientPage', () => ({
  default: () => <div data-testid="settings-client" />
}))

describe('Settings Page RBAC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWhereCalls.length = 0
  })

  it('Root Admin can access settings page', async () => {
    vi.mocked(auth.getSession).mockResolvedValue({ role: 'admin', isGlobalAdmin: true, isRootAdmin: true } as any)
    
    await SettingsPage()
    expect(redirect).not.toHaveBeenCalled()
  })

  it('filters out soft-deleted categories via isActive where clause', async () => {
    vi.mocked(auth.getSession).mockResolvedValue({ role: 'admin', isGlobalAdmin: true, isRootAdmin: true } as any)

    await SettingsPage()
    const categoryQuery = mockWhereCalls.find(call => call.table === 'categories')
    expect(categoryQuery).toBeDefined()
    expect(categoryQuery?.cond).toBeDefined()
    const condJson = JSON.stringify(categoryQuery?.cond)
    expect(condJson).toContain('is_active')
    expect(condJson).toContain('true')
  })

  it('Owner is redirected from settings page', async () => {
    vi.mocked(auth.getSession).mockResolvedValue({ role: 'owner', isGlobalAdmin: true, isGlobalOwner: true, isRootAdmin: false } as any)
    
    await SettingsPage()
    expect(redirect).toHaveBeenCalledWith('/management')
  })

  it('Manager is redirected from settings page', async () => {
    vi.mocked(auth.getSession).mockResolvedValue({ role: 'manager', isGlobalAdmin: false, isRootAdmin: false } as any)
    
    await SettingsPage()
    expect(redirect).toHaveBeenCalledWith('/management')
  })

  it('Read-Only is redirected from settings page', async () => {
    vi.mocked(auth.getSession).mockResolvedValue({ role: 'readonly', isGlobalOwner: false, isRootAdmin: false } as any)
    
    await SettingsPage()
    expect(redirect).toHaveBeenCalledWith('/management')
  })
})
