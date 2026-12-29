import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, waitFor } from '@testing-library/react'
import { GenericEntityModal } from '@/components/GenericEntityModal'
import * as nextNavigation from 'next/navigation'

vi.mock('lucide-react')

const mockAction = vi.fn().mockResolvedValue({})
const mockRefresh = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mockAction.mockResolvedValue({})
  vi.spyOn(nextNavigation, 'useRouter').mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    refresh: mockRefresh,
  } as any)
})

const allFields = [
  { name: 'name', label: 'Name', type: 'text' as const, required: true, placeholder: 'Enter name' },
  { name: 'qty', label: 'Qty', type: 'number' as const },
  { name: 'color', label: 'Color', type: 'color' as const, defaultValue: '#ff0000' },
  { name: 'status', label: 'Status', type: 'select' as const, options: [{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }] },
  { name: 'isActive', label: 'Active?', type: 'checkbox' as const, defaultValue: true },
]

describe('GenericEntityModal component', () => {
  it('returns null when isOpen=false', () => {
    const { container } = render(
      <GenericEntityModal isOpen={false} onClose={vi.fn()} title="Category" fields={[]} addAction={mockAction} />
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders add form with correct title when no editData', () => {
    const { getByText } = render(
      <GenericEntityModal isOpen={true} onClose={vi.fn()} title="Category" fields={[]} addAction={mockAction} />
    )
    expect(getByText('Add New Category')).toBeTruthy()
    expect(getByText('Create Category')).toBeTruthy()
  })

  it('renders edit form when editData is provided', () => {
    const { getByText } = render(
      <GenericEntityModal
        isOpen={true} onClose={vi.fn()} title="Category" fields={allFields}
        addAction={mockAction} updateAction={mockAction}
        editData={{ id: 'c1', name: 'Food', color: '#ff0000', status: 'active', isActive: true }}
      />
    )
    expect(getByText('Edit Category')).toBeTruthy()
    expect(getByText('Save Changes')).toBeTruthy()
  })

  it('renders all field types: text, number, color, select, checkbox', () => {
    const { container } = render(
      <GenericEntityModal isOpen={true} onClose={vi.fn()} title="Item" fields={allFields} addAction={mockAction} />
    )
    expect(container.querySelector('input[type="text"]')).toBeTruthy()
    expect(container.querySelector('input[type="number"]')).toBeTruthy()
    expect(container.querySelector('input[type="color"]')).toBeTruthy()
    expect(container.querySelector('select')).toBeTruthy()
    expect(container.querySelector('input[type="checkbox"]')).toBeTruthy()
  })

  it('renders hidden fields from hiddenFields prop', () => {
    const { container } = render(
      <GenericEntityModal isOpen={true} onClose={vi.fn()} title="Item" fields={[]}
        addAction={mockAction} hiddenFields={{ branchId: 'b1', extra: 'val' }}
      />
    )
    const hidden = container.querySelectorAll('input[type="hidden"]') as NodeListOf<HTMLInputElement>
    const names = Array.from(hidden).map(i => i.name)
    expect(names).toContain('branchId')
    expect(names).toContain('extra')
  })

  it('calls onClose when backdrop clicked', () => {
    const onClose = vi.fn()
    const { container } = render(
      <GenericEntityModal isOpen={true} onClose={onClose} title="Item" fields={[]} addAction={mockAction} />
    )
    const backdrop = container.querySelector('.absolute.inset-0') as HTMLElement
    fireEvent.click(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows select with options including placeholder', () => {
    const { container } = render(
      <GenericEntityModal isOpen={true} onClose={vi.fn()} title="Item"
        fields={[{ name: 'status', label: 'Status', type: 'select' as const, options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] }]}
        addAction={mockAction}
      />
    )
    const options = container.querySelectorAll('option')
    expect(options.length).toBe(3)
  })

  it('refreshes, closes on add success, and stays open when reopened', async () => {
    const addAction = vi.fn().mockResolvedValue({ success: true })
    const onClose = vi.fn()
    const props = {
      title: 'Expense Category',
      fields: [{ name: 'name', label: 'Category Name', type: 'text' as const, required: true }],
      addAction,
      onClose,
    }

    const { rerender, getByRole, getByText } = render(
      <GenericEntityModal isOpen={true} {...props} />
    )

    fireEvent.change(getByRole('textbox'), { target: { value: 'Gas' } })
    fireEvent.click(getByRole('button', { name: 'Create Expense Category' }))

    await waitFor(() => {
      expect(addAction).toHaveBeenCalledTimes(1)
      expect(mockRefresh).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    // Close and reopen modal — must reset action state and stay open
    rerender(<GenericEntityModal isOpen={false} {...props} />)
    rerender(<GenericEntityModal isOpen={true} {...props} />)

    expect(getByText('Add New Expense Category')).toBeTruthy()
    expect((getByRole('textbox') as HTMLInputElement).value).toBe('')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockRefresh).toHaveBeenCalledTimes(1)
  })

  it('calls updateAction, refreshes router, and closes on edit success', async () => {
    const addAction = vi.fn()
    const updateAction = vi.fn().mockResolvedValue({ success: true })
    const onClose = vi.fn()

    const { getByRole } = render(
      <GenericEntityModal
        isOpen={true}
        onClose={onClose}
        title="Expense Category"
        fields={[{ name: 'name', label: 'Category Name', type: 'text' as const, required: true }]}
        addAction={addAction}
        updateAction={updateAction}
        editData={{ id: 'cat-1', name: 'Gas' }}
      />
    )

    fireEvent.change(getByRole('textbox'), { target: { value: 'LPG Gas' } })
    fireEvent.click(getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => {
      expect(updateAction).toHaveBeenCalledTimes(1)
      expect(addAction).not.toHaveBeenCalled()
      expect(mockRefresh).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('displays server action error without closing or refreshing, and clears error on reopen', async () => {
    const addAction = vi.fn().mockResolvedValue({ error: 'Category already exists' })
    const onClose = vi.fn()
    const props = {
      title: 'Expense Category',
      fields: [{ name: 'name', label: 'Category Name', type: 'text' as const, required: true }],
      addAction,
      onClose,
    }

    const { rerender, getByRole, getByText, queryByText } = render(
      <GenericEntityModal isOpen={true} {...props} />
    )

    fireEvent.change(getByRole('textbox'), { target: { value: 'Gas' } })
    fireEvent.click(getByRole('button', { name: 'Create Expense Category' }))

    await waitFor(() => {
      expect(getByText('Category already exists')).toBeTruthy()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockRefresh).not.toHaveBeenCalled()

    // Close and reopen -> stale error must be gone
    rerender(<GenericEntityModal isOpen={false} {...props} />)
    rerender(<GenericEntityModal isOpen={true} {...props} />)
    expect(queryByText('Category already exists')).toBeNull()
  })

  it('resets form values and switches cleanly between edit items and add mode', async () => {
    const addAction = vi.fn().mockResolvedValue({ success: true })
    const updateAction = vi.fn().mockResolvedValue({ success: true })
    const onClose = vi.fn()
    const fields = [
      { name: 'name', label: 'Category Name', type: 'text' as const, required: true },
      { name: 'color', label: 'Color', type: 'color' as const },
      { name: 'status', label: 'Status', type: 'select' as const, options: [{ value: 'active', label: 'Active' }] },
    ]

    const { rerender, getByRole, container, getByText } = render(
      <GenericEntityModal
        isOpen={true}
        onClose={onClose}
        title="Expense Category"
        fields={fields}
        addAction={addAction}
        updateAction={updateAction}
        editData={{ id: 'c1', name: 'Gas', color: '#ff0000', status: 'active' }}
      />
    )

    expect((getByRole('textbox') as HTMLInputElement).value).toBe('Gas')
    expect((container.querySelector('input[type="color"]') as HTMLInputElement).value).toBe('#ff0000')
    expect((container.querySelector('input[name="id"]') as HTMLInputElement).value).toBe('c1')

    // Switch directly to a second edited item
    rerender(
      <GenericEntityModal
        isOpen={true}
        onClose={onClose}
        title="Expense Category"
        fields={fields}
        addAction={addAction}
        updateAction={updateAction}
        editData={{ id: 'c2', name: 'Rent' }}
      />
    )

    expect((getByRole('textbox') as HTMLInputElement).value).toBe('Rent')
    // Falls back to default color when editData omits color
    expect((container.querySelector('input[type="color"]') as HTMLInputElement).value).toBe('#64748b')
    expect((container.querySelector('input[name="id"]') as HTMLInputElement).value).toBe('c2')

    // Switch to add mode
    rerender(
      <GenericEntityModal
        isOpen={true}
        onClose={onClose}
        title="Expense Category"
        fields={fields}
        addAction={addAction}
        updateAction={updateAction}
        editData={null}
      />
    )

    expect(getByText('Add New Expense Category')).toBeTruthy()
    expect((getByRole('textbox') as HTMLInputElement).value).toBe('')
    expect(container.querySelector('input[name="id"]')).toBeNull()
  })

  it('calls onClose without refreshing when clicking close button', () => {
    const onClose = vi.fn()
    const { container } = render(
      <GenericEntityModal isOpen={true} onClose={onClose} title="Category" fields={[]} addAction={mockAction} />
    )
    const closeBtn = container.querySelector('button[type="button"], .border-b button') as HTMLButtonElement
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('falls back to addAction when editData is passed without updateAction', async () => {
    const addAction = vi.fn().mockResolvedValue({ success: true })
    const onClose = vi.fn()
    const { getByRole } = render(
      <GenericEntityModal
        isOpen={true}
        onClose={onClose}
        title="Category"
        fields={[{ name: 'name', label: 'Name', type: 'text' as const }]}
        addAction={addAction}
        editData={{ id: 'c1', name: 'Gas' }}
      />
    )

    fireEvent.click(getByRole('button', { name: 'Save Changes' }))
    await waitFor(() => {
      expect(addAction).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })
})
