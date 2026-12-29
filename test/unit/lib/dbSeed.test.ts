import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import bcrypt from 'bcryptjs';

const {
  mockSelect,
  mockFrom,
  mockLimit,
  mockInsert,
  mockValues,
  mockOnConflictDoUpdate,
  mockOnConflictDoNothing,
} = vi.hoisted(() => {
  const mockOnConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
  const mockOnConflictDoNothing = vi.fn().mockResolvedValue(undefined);
  const mockValues = vi.fn().mockReturnValue({
    onConflictDoUpdate: mockOnConflictDoUpdate,
    onConflictDoNothing: mockOnConflictDoNothing,
  });
  const mockInsert = vi.fn().mockReturnValue({
    values: mockValues,
  });

  const mockLimit = vi.fn().mockResolvedValue([]);
  const mockFrom = vi.fn().mockImplementation(() => {
    const p: any = Promise.resolve([]);
    p.limit = mockLimit;
    return p;
  });
  const mockSelect = vi.fn().mockReturnValue({
    from: mockFrom,
  });

  return {
    mockSelect,
    mockFrom,
    mockLimit,
    mockInsert,
    mockValues,
    mockOnConflictDoUpdate,
    mockOnConflictDoNothing,
  };
});

vi.mock('../../../db/index', () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
  },
}));

vi.mock('bcryptjs', () => ({
  default: {
    hash: vi.fn().mockResolvedValue('$2b$10$hashedAdminPassword'),
  },
}));

describe('db/seed.ts', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...origEnv };
    delete process.env.SEED_FORCE;
    mockLimit.mockResolvedValue([]);
    mockFrom.mockImplementation(() => {
      const p: any = Promise.resolve([]);
      p.limit = mockLimit;
      return p;
    });
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('seeds config, branches, departments, roles, categories, and admin user on a fresh DB', async () => {
    process.env.ADMIN_PASSWORD = 'StrongTestPassword!123';
    const { seed } = await import('../../../db/seed');
    await seed();

    expect(mockInsert).toHaveBeenCalled();
    expect(mockOnConflictDoUpdate).toHaveBeenCalledTimes(1); // config
    expect(mockOnConflictDoNothing).toHaveBeenCalled(); // branches, depts, roles, categories, user
    expect(bcrypt.hash).toHaveBeenCalledWith('StrongTestPassword!123', 10);
  });

  it('skips seeding when database is already initialized', async () => {
    process.env.ADMIN_PASSWORD = 'StrongTestPassword!123';
    mockLimit.mockResolvedValueOnce([{ id: 'existing-config' }]);
    const { seed } = await import('../../../db/seed');
    await seed();

    expect(mockInsert).not.toHaveBeenCalled();
    expect(bcrypt.hash).not.toHaveBeenCalled();
  });

  it('throws when ADMIN_PASSWORD is missing on a fresh DB', async () => {
    delete process.env.ADMIN_PASSWORD;
    const { seed } = await import('../../../db/seed');

    await expect(seed()).rejects.toThrow('[seed] ADMIN_PASSWORD is required');
    expect(mockInsert).not.toHaveBeenCalled();
    expect(bcrypt.hash).not.toHaveBeenCalled();
  });

  it('skips creating a duplicate admin user when SEED_FORCE=true and name already exists', async () => {
    process.env.SEED_FORCE = 'true';
    process.env.ADMIN_PASSWORD = 'StrongTestPassword!123';
    // Return existing Abhishek user for the last select call (users lookup)
    let callCount = 0;
    mockFrom.mockImplementation(() => {
      callCount++;
      const rows = callCount === 5 ? [{ id: 'other-uuid', name: 'abhishek' }] : [];
      const p: any = Promise.resolve(rows);
      p.limit = mockLimit;
      return p;
    });

    const { seed } = await import('../../../db/seed');
    await seed();

    expect(bcrypt.hash).not.toHaveBeenCalled();
  });
});
