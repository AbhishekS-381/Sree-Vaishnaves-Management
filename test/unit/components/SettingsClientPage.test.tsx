import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, waitFor, screen } from '@testing-library/react'
import * as nextNavigation from 'next/navigation'
import SettingsClientPage from '@/app/management/settings/SettingsClientPage'
import * as categoriesActions from '@/app/actions/categories'
import * as settingsActions from '@/app/actions/settings'
import * as usersActions from '@/app/actions/users'
import * as configActions from '@/app/actions/config'

vi.mock('lucide-react')

vi.mock('@/app/actions/categories', () => ({
  addCategory: vi.fn().mockResolvedValue({ success: true }),
  updateCategory: vi.fn().mockResolvedValue({ success: true }),
  deleteCategory: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock('@/app/actions/settings', () => ({
  addDepartment: vi.fn().mockResolvedValue({ success: true }),
  updateDepartment: vi.fn().mockResolvedValue({ success: true }),
  deleteDepartment: vi.fn().mockResolvedValue({ success: true }),
  addRole: vi.fn().mockResolvedValue({ success: true }),
  updateRole: vi.fn().mockResolvedValue({ success: true }),
  deleteRole: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock('@/app/actions/users', () => ({
  addUser: vi.fn().mockResolvedValue({ success: true }),
  updateUser: vi.fn().mockResolvedValue({ success: true }),
  deleteUser: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock('@/app/actions/config', () => ({
  toggleModule: vi.fn().mockResolvedValue({ success: true }),
  updatePosGstRate: vi.fn().mockResolvedValue({ success: true }),
}))

const mockRefresh = vi.fn()

const baseProps = {
  departments: [{ id: 'd1', name: 'Kitchen' }],
  roles: [{ id: 'r1', name: 'Chef', departmentIds: ['d1'] }],
  categories: [
    { id: 'c1', name: 'Gas', color: '#ef4444' },
    { id: 'c2', name: 'Rent', color: '#8b5cf6' },
  ],
  users: [
    { id: 'u1', name: 'AdminUser', role: 'admin' },
    { id: 'u2', name: 'ManagerUser', role: 'manager' },
  ],
  config: {
    attendance: true,
    payroll: true,
    vendors: true,
    inventory: true,
    menu: true,
    reports: true,
    pos: true,
    posDefaultGstPercent: 5,
    posDefaultParcelPercent: 10,
    posDefaultAcPercent: 15,
    posPricingMode: 'percentage',
  },
  sessionRole: 'admin',
  branches: [{ id: 'b1', name: 'Main Branch' }],
}

describe('SettingsClientPage component', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(nextNavigation, 'useRouter').mockReturnValue({
      push: vi.fn(),
      replace: vi.fn(),
      prefetch: vi.fn(),
      back: vi.fn(),
      refresh: mockRefresh,
    } as any)
    vi.spyOn(window, 'alert').mockImplementation(() => {})
  })

  it('renders departments, roles, categories, modules, and users', () => {
    render(<SettingsClientPage {...baseProps} />)
    expect(screen.getByText('Kitchen')).toBeDefined()
    expect(screen.getByText('Chef')).toBeDefined()
    expect(screen.getByText('Gas')).toBeDefined()
    expect(screen.getByText('Rent')).toBeDefined()
    expect(screen.getByText('AdminUser')).toBeDefined()
    expect(screen.getByText('ManagerUser')).toBeDefined()
  })

  it('opens Add and Edit Expense Category modals cleanly and resets state on close', async () => {
    const { container } = render(<SettingsClientPage {...baseProps} />)

    // Edit Gas category
    const gasRow = screen.getByText('Gas').closest('.group') as HTMLElement
    const gasButtons = gasRow.querySelectorAll('button')
    fireEvent.click(gasButtons[0]) // pencil
    expect(screen.getByText('Edit Expense Category')).toBeDefined()
    expect((container.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Gas')

    // Close modal without saving
    fireEvent.click(container.querySelector('.border-b button') as HTMLButtonElement)
    expect(screen.queryByText('Edit Expense Category')).toBeNull()

    // Click + Add in Expense Categories section -> must open fresh Add modal, not stale Edit data
    const catSection = screen.getByText('Expense Categories').closest('section') as HTMLElement
    fireEvent.click(catSection.querySelector('button') as HTMLButtonElement)
    expect(screen.getByText('Add New Expense Category')).toBeDefined()
    expect((container.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('')
  })

  it('adds a category, refreshes, closes, and can reopen Add modal immediately', async () => {
    const { container } = render(<SettingsClientPage {...baseProps} />)
    const catSection = screen.getByText('Expense Categories').closest('section') as HTMLElement
    const addBtn = catSection.querySelector('button') as HTMLButtonElement

    fireEvent.click(addBtn)
    fireEvent.change(container.querySelector('input[name="name"]') as HTMLInputElement, { target: { value: 'Diesel' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create Expense Category' }))

    await waitFor(() => {
      expect(categoriesActions.addCategory).toHaveBeenCalledTimes(1)
      expect(mockRefresh).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('Add New Expense Category')).toBeNull()
    })

    // Reopen immediately without page refresh
    fireEvent.click(addBtn)
    expect(screen.getByText('Add New Expense Category')).toBeDefined()
    expect((container.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('')
  })

  it('confirms category deletion and refreshes; cancels without deleting', async () => {
    render(<SettingsClientPage {...baseProps} />)
    const gasRow = screen.getByText('Gas').closest('.group') as HTMLElement
    const deleteIconBtn = gasRow.querySelectorAll('button')[1]

    // Open and cancel
    fireEvent.click(deleteIconBtn)
    expect(screen.getByText('Delete the "Gas" category? This cannot be undone.')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(categoriesActions.deleteCategory).not.toHaveBeenCalled()

    // Open and confirm
    fireEvent.click(deleteIconBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => {
      expect(categoriesActions.deleteCategory).toHaveBeenCalledWith('c1')
      expect(mockRefresh).toHaveBeenCalledTimes(1)
    })
  })

  it('alerts error when deleting an already-deleted category and still refreshes', async () => {
    vi.mocked(categoriesActions.deleteCategory).mockResolvedValueOnce({ error: 'Category not found' })
    render(<SettingsClientPage {...baseProps} />)
    const gasRow = screen.getByText('Gas').closest('.group') as HTMLElement
    fireEvent.click(gasRow.querySelectorAll('button')[1])
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(window.alert).toHaveBeenCalledWith('Category not found')
      expect(mockRefresh).toHaveBeenCalledTimes(1)
    })
  })

  it('handles department, role, and user delete confirmations and error alerts', async () => {
    vi.mocked(settingsActions.deleteDepartment).mockResolvedValueOnce({ error: 'Dept in use' })
    vi.mocked(usersActions.deleteUser).mockResolvedValueOnce({ success: true })
    render(<SettingsClientPage {...baseProps} />)

    // Department delete with error
    const deptRow = screen.getByText('Kitchen').closest('.group') as HTMLElement
    fireEvent.click(deptRow.querySelectorAll('button')[1])
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Dept in use'))

    // User delete (only non-admin has delete button)
    const mgrRow = screen.getByText('ManagerUser').closest('.group') as HTMLElement
    fireEvent.click(mgrRow.querySelectorAll('button')[1])
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(usersActions.deleteUser).toHaveBeenCalledWith('u2'))
  })

  it('opens and resets Department modal and toggles module', async () => {
    const { container } = render(<SettingsClientPage {...baseProps} />)
    const deptSection = screen.getByText('Departments').closest('section') as HTMLElement
    fireEvent.click(deptSection.querySelector('button') as HTMLButtonElement)
    expect(screen.getByText('Add New Department')).toBeDefined()
    fireEvent.click(container.querySelector('.border-b button') as HTMLButtonElement)
    expect(screen.queryByText('Add New Department')).toBeNull()

    // Change POS pricing mode
    fireEvent.change(screen.getByLabelText('AC & Parcel Pricing Method'), { target: { value: 'item_price' } })
    await waitFor(() => expect(configActions.updatePosGstRate).toHaveBeenCalled())
  })

  it('renders empty-state placeholders when master lists are empty', () => {
    render(
      <SettingsClientPage
        {...baseProps}
        departments={[]}
        roles={[]}
        categories={[]}
        users={[]}
        sessionRole="manager"
      />
    )
    expect(screen.getByText('No departments added yet.')).toBeDefined()
    expect(screen.getByText('No roles added yet.')).toBeDefined()
    expect(screen.getByText('No expense categories added yet.')).toBeDefined()
    expect(screen.queryByText('System Users & Access')).toBeNull()
  })
})
