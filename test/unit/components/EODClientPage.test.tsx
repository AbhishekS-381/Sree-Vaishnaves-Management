import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, waitFor, screen, act } from '@testing-library/react'
import EODClientPage from '@/app/management/eod/EODClientPage'
import * as eodActions from '@/app/actions/eod'
import { useEODSave } from '@/hooks/useEODSave'
import * as draftHooks from '@/lib/useDraft'

vi.mock('lucide-react', () => ({
  Calendar: () => <div data-testid="icon-calendar" />, Store: () => null, DollarSign: () => null, 
  Edit3: () => null, Loader2: () => null, Save: () => null, 
  ShoppingCart: () => null, Info: () => null, TrendingDown: () => null, 
  TrendingUp: () => null, Wallet: () => null, ChevronDown: () => null, ChevronUp: () => null, 
  AlertTriangle: () => <div data-testid="icon-alert" />, CheckCircle: () => null, ReceiptText: () => null, Activity: () => null,
  Scale: () => null, AlertCircle: () => null, Trash2: () => null
}))

vi.mock('@/app/actions/eod', () => ({
  getEODByDate: vi.fn(),
  getExpensesByDate: vi.fn(),
  deleteEODEntry: vi.fn()
}))

vi.mock('@/app/actions/pos', () => ({
  getPosDataForEOD: vi.fn().mockResolvedValue({ data: null })
}))

vi.mock('@/lib/useDraft', () => ({
  useDraft: vi.fn()
}))

vi.mock('@/hooks/useEODSave', () => ({
  useEODSave: vi.fn()
}))

const mockBranches = [{ id: 'b1', name: 'Main Branch' }]
const mockCategories = [{ id: 'c1', name: 'Raw Material' }]
const today = new Date().toISOString().split('T')[0]
const mockAttendance = [
  { branchId: 'b1', status: 'present', date: today },
  { branchId: 'b1', status: 'present', date: today },
  { branchId: 'b1', status: 'absent', date: today }
] // Should count as 2 staff on duty

describe('EODClientPage component', () => {
  const mockHandleSave = vi.fn()
  const mockSaveDraft = vi.fn()
  const mockClearDraft = vi.fn()
  const mockLoadDraft = vi.fn().mockReturnValue(null)

  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadDraft.mockReturnValue(null)
    vi.mocked(eodActions.getEODByDate).mockResolvedValue(null)
    vi.mocked(eodActions.getExpensesByDate).mockResolvedValue([])
    vi.mocked(useEODSave).mockReturnValue({
      isSaving: false,
      handleSave: mockHandleSave
    })
    vi.mocked(draftHooks.useDraft).mockReturnValue({
      saveDraft: mockSaveDraft,
      loadDraft: mockLoadDraft,
      clearDraft: mockClearDraft
    })
  })

  it('renders EOD form correctly and auto-fills staffOnDuty from attendance', async () => {
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={mockAttendance} />)
    
    // opsEnabled should be true automatically because of attendance matching

    await waitFor(() => {
      // Find the input by its label or ID
      const staffInput = screen.getByDisplayValue('2')
      expect(staffInput).toBeDefined()
    })
  })

  it('calculates total income correctly', async () => {
    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    
    await waitFor(() => {
      const inputs = container.querySelectorAll('input[type="number"]')
      expect(inputs.length).toBeGreaterThan(0)
    })

    const inputs = container.querySelectorAll('input[type="number"]')
    // 0: Dine-in cash, 1: Dine-in UPI, 2: Takeaway cash, 3: Takeaway UPI
    fireEvent.change(inputs[0], { target: { value: '1000' } }) // Dine-In Cash
    fireEvent.change(inputs[1], { target: { value: '2000' } }) // Dine-In UPI
    fireEvent.change(inputs[2], { target: { value: '3000' } }) // Takeaway Cash
    fireEvent.change(inputs[3], { target: { value: '4000' } }) // Takeaway UPI

    await waitFor(() => {
      // Total should be 10000 -> 10,000 format
      expect(container.textContent).toContain('10,000')
    })
  })

  it('calculates cash discrepancy and highlights correctly', async () => {
    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    
    await waitFor(() => {
      const inputs = container.querySelectorAll('input[type="number"]')
      expect(inputs.length).toBeGreaterThan(0)
    })

    const inputs = container.querySelectorAll('input[type="number"]')
    fireEvent.change(inputs[0], { target: { value: '5000' } }) // Dine-In Cash
    fireEvent.change(inputs[4], { target: { value: '1000' } }) // Opening Float
    fireEvent.change(inputs[5], { target: { value: '5500' } }) // Actual Closing Float

    await waitFor(() => {
      expect(container.textContent).toContain('₹-500')
    })
  })

  it('shows warning modal if submitting with float incomplete', async () => {
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    
    const editBtn = await screen.findByText('Edit EOD')
    fireEvent.click(editBtn)
    await screen.findByText('Submit EOD Entry')
    // Set income but NO float
    const inputs = document.querySelectorAll('input[type="number"]')
    fireEvent.change(inputs[0], { target: { value: '5000' } })
    fireEvent.change(inputs[inputs.length - 2], { target: { value: '100' } }) // Opening float only

    const saveBtn = screen.getByText('Submit EOD Entry')
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(screen.getByText(/Check Before Saving/i)).toBeDefined()
      expect(screen.getByText(/Opening float entered but closing float is missing/i)).toBeDefined()
    })
  })

  it('shows warning modal if billing gap > 1000', async () => {
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    
    const editBtn = await screen.findByText('Edit EOD')
    fireEvent.click(editBtn)
    await screen.findByText('Submit EOD Entry')
    // Enable Billing
    fireEvent.click(screen.getByText('Billing System Report'))

    const inputs = document.querySelectorAll('input[type="number"]')
    fireEvent.change(inputs[0], { target: { value: '5000' } }) // Cash collected
    fireEvent.change(inputs[inputs.length - 2], { target: { value: '1000' } }) // Float
    fireEvent.change(inputs[inputs.length - 1], { target: { value: '6000' } }) // Closing Float (perfect recon)
    
    // Set total billed to 10000, collected 5000 -> gap is 5000
    fireEvent.change(inputs[4], { target: { value: '10000' } })

    const saveBtn = screen.getByText('Submit EOD Entry')
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(screen.getByText(/Check Before Saving/i)).toBeDefined()
      expect(screen.getByText(/Large billing gap/i)).toBeDefined()
    })
  })

  it('shows zero revenue confirmation banner when handleSave returns ZERO_REVENUE_UNCONFIRMED', async () => {
    mockHandleSave.mockResolvedValue({ success: false, error: 'ZERO_REVENUE_UNCONFIRMED' })
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)

    const editBtn = await screen.findByText('Edit EOD')
    fireEvent.click(editBtn)
    await screen.findByText('Submit EOD Entry')
    const inputs = document.querySelectorAll('input[type="number"]')
    fireEvent.change(inputs[inputs.length - 2], { target: { value: '1000' } }) // Float
    fireEvent.change(inputs[inputs.length - 1], { target: { value: '1000' } }) // Closing Float

    const saveBtn = screen.getByText('Submit EOD Entry')
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(screen.getByText(/All income fields are ₹0/i)).toBeDefined()
    })
  })

  it('restores draft with billing and ops toggles', async () => {
    mockLoadDraft.mockReturnValue({
      income: { dineInCash: 100 },
      billingEnabled: true,
      opsEnabled: true,
      billing: { totalBillAmount: 500 },
      ops: { staffOnDuty: 3 }
    })
    
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    
    // Wait for the restore draft banner to appear after loading completes
    const restoreBtn = await screen.findByText('Restore')
    fireEvent.click(restoreBtn)

    await waitFor(() => {
      expect(screen.getByDisplayValue('500')).toBeDefined() // Billing amount restored
      expect(screen.getByDisplayValue('3')).toBeDefined() // Staff amount restored
    })
  })

  it('locks form when EOD is already locked', async () => {
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      status: 'locked',
      income: { dineInCash: 100, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
      openingFloat: 50,
      actualClosingFloat: 150
    } as any)

    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    
    await waitFor(() => {
      const inputs = container.querySelectorAll('input[type="number"]') as NodeListOf<HTMLInputElement>
      expect(inputs.length).toBeGreaterThan(0)
      expect(inputs[0].disabled).toBe(true)
    })

    expect(screen.getByText('Locked Read-Only')).toBeDefined()
    expect(screen.queryByText('Edit EOD')).toBeNull()
    expect(screen.queryByText('Submit EOD Entry')).toBeNull()
    expect(screen.queryByText('Update EOD Entry')).toBeNull()
    // Date picker must remain enabled so users can navigate to other dates
    const dateInput = container.querySelector('input[type="date"]') as HTMLInputElement
    expect(dateInput.disabled).toBe(false)
  })

  it('opens submitted EOD in view-only mode and toggles edit mode via Edit EOD / Cancel Edit', async () => {
    const recentCreatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() // 2 hours ago
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      id: 'eod-1',
      status: 'submitted',
      createdAt: recentCreatedAt,
      updatedAt: recentCreatedAt,
      income: { dineInCash: 1200, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
      openingFloat: 500,
      actualClosingFloat: 1700
    } as any)

    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={false} />)

    await waitFor(() => {
      expect(screen.getByText(/Submitted · View Only/i)).toBeDefined()
    })

    const getFirstNumber = () => container.querySelector('input[type="number"]') as HTMLInputElement
    expect(getFirstNumber().disabled).toBe(true)
    expect(screen.queryByText('Submit EOD Entry')).toBeNull()
    expect(screen.queryByText('Update EOD Entry')).toBeNull()

    // Click Edit EOD to unlock form
    fireEvent.click(screen.getByText('Edit EOD'))
    expect(getFirstNumber().disabled).toBe(false)
    expect(screen.getByText('Editing Existing Entry')).toBeDefined()
    expect(screen.getByText('Update EOD Entry')).toBeDefined()

    // Modify value and Cancel Edit -> reverts to saved value and returns to view-only
    fireEvent.change(getFirstNumber(), { target: { value: '9999' } })
    expect(getFirstNumber().value).toBe('9999')
    fireEvent.click(screen.getByText('Cancel Edit'))
    expect(getFirstNumber().value).toBe('1200')
    expect(getFirstNumber().disabled).toBe(true)
    expect(screen.queryByText('Update EOD Entry')).toBeNull()
  })

  it('blocks editing for non-global-admin when EOD is older than 24 hours', async () => {
    const oldCreatedAt = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString() // 26 hours ago
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      id: 'eod-old',
      status: 'submitted',
      createdAt: oldCreatedAt,
      updatedAt: oldCreatedAt,
      income: { dineInCash: 800, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
      openingFloat: 100,
      actualClosingFloat: 900
    } as any)

    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={false} />)

    await waitFor(() => {
      expect(screen.getByText(/Locked \(>24h\) Read-Only/i)).toBeDefined()
    })
    expect(screen.getByText(/older than 24 hours/i)).toBeDefined()
    expect(screen.queryByText('Edit EOD')).toBeNull()
    expect((container.querySelector('input[type="number"]') as HTMLInputElement).disabled).toBe(true)
  })

  it('allows global admin to edit an EOD entry older than 24 hours or locked', async () => {
    const oldCreatedAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      id: 'eod-old-admin',
      status: 'locked',
      createdAt: oldCreatedAt,
      updatedAt: oldCreatedAt,
      income: { dineInCash: 800, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
      openingFloat: 100,
      actualClosingFloat: 900
    } as any)

    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={true} />)

    await waitFor(() => {
      expect(screen.getByText(/Submitted · View Only/i)).toBeDefined()
    })

    // View-only by default, but Edit EOD button is available for global admin
    expect((container.querySelector('input[type="number"]') as HTMLInputElement).disabled).toBe(true)
    // Owner / non-root-admin should NOT see Delete EOD button
    expect(screen.queryByText('Delete EOD')).toBeNull()
    fireEvent.click(screen.getByText('Edit EOD'))
    expect((container.querySelector('input[type="number"]') as HTMLInputElement).disabled).toBe(false)
    expect(screen.getByText('Update EOD Entry')).toBeDefined()
  })

  it('opens empty/unsubmitted default date in view-only mode until Edit EOD is clicked', async () => {
    mockLoadDraft.mockReturnValue(null)
    vi.mocked(eodActions.getEODByDate).mockResolvedValue(null)
    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={true} isAdmin={true} />)

    await waitFor(() => {
      expect(screen.getByText(/Not Submitted · View Only/i)).toBeDefined()
    })
    const firstInput = container.querySelector('input[type="number"]') as HTMLInputElement
    expect(firstInput.disabled).toBe(true)
    expect(screen.getByText('Edit EOD')).toBeDefined()
    expect(screen.queryByText('Delete EOD')).toBeNull()
    expect(screen.queryByText('Submit EOD Entry')).toBeNull()

    fireEvent.click(screen.getByText('Edit EOD'))
    expect(firstInput.disabled).toBe(false)
    expect(screen.getByText('New Entry')).toBeDefined()
    expect(screen.getByText('Submit EOD Entry')).toBeDefined()
  })

  it('shows Delete EOD only for admin, confirms deletion, and reloads empty state', async () => {
    const recentCreatedAt = new Date().toISOString()
    vi.mocked(eodActions.getEODByDate)
      .mockResolvedValueOnce({
        id: 'eod-del',
        status: 'submitted',
        createdAt: recentCreatedAt,
        updatedAt: recentCreatedAt,
        income: { dineInCash: 500, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
      } as any)
      .mockResolvedValueOnce(null)
    vi.mocked(eodActions.deleteEODEntry).mockResolvedValue({ success: true })

    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={true} isAdmin={true} />)

    const deleteBtn = await screen.findByText('Delete EOD')
    fireEvent.click(deleteBtn)

    await waitFor(() => {
      expect(screen.getByText('Delete EOD Entry')).toBeDefined()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(eodActions.deleteEODEntry).toHaveBeenCalledWith(today, 'b1')
      expect(screen.getByText('EOD entry deleted successfully')).toBeDefined()
      expect(screen.getByText(/Not Submitted · View Only/i)).toBeDefined()
      expect(screen.getByText('Edit EOD')).toBeDefined()
    })
  })

  it('cancelling delete modal closes it without calling deleteEODEntry', async () => {
    const recentCreatedAt = new Date().toISOString()
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      id: 'eod-del-cancel',
      status: 'submitted',
      createdAt: recentCreatedAt,
      updatedAt: recentCreatedAt,
      income: { dineInCash: 500, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
    } as any)

    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={true} isAdmin={true} />)
    fireEvent.click(await screen.findByText('Delete EOD'))
    await waitFor(() => expect(screen.getByText('Delete EOD Entry')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete EOD Entry')).toBeNull()
    expect(eodActions.deleteEODEntry).not.toHaveBeenCalled()
  })

  it('shows error toast when deleteEODEntry fails and keeps entry loaded', async () => {
    const recentCreatedAt = new Date().toISOString()
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      id: 'eod-del-err',
      status: 'submitted',
      createdAt: recentCreatedAt,
      updatedAt: recentCreatedAt,
      income: { dineInCash: 500, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
    } as any)
    vi.mocked(eodActions.deleteEODEntry).mockResolvedValue({ error: 'Transaction failed' })

    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={true} isAdmin={true} />)
    fireEvent.click(await screen.findByText('Delete EOD'))
    await waitFor(() => expect(screen.getByText('Delete EOD Entry')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(screen.getByText('Transaction failed')).toBeDefined()
      expect(screen.getByText(/Submitted · View Only/i)).toBeDefined()
    })
  })

  it('handles save error, warning, and success (reloading into view-only)', async () => {
    const savedAt = new Date().toISOString()
    vi.mocked(eodActions.getEODByDate)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'eod-saved',
        status: 'submitted',
        createdAt: savedAt,
        updatedAt: savedAt,
        income: { dineInCash: 3000, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
        openingFloat: 500,
        actualClosingFloat: 3500,
      } as any)
    mockHandleSave
      .mockResolvedValueOnce({ error: 'EOD for this date is already locked.' })
      .mockResolvedValueOnce({ success: true, warning: 'Minor sync warning' })

    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} isGlobalAdmin={true} isAdmin={true} />)
    fireEvent.click(await screen.findByText('Edit EOD'))
    const inputs = container.querySelectorAll('input[type="number"]')
    fireEvent.change(inputs[0], { target: { value: '3000' } })
    fireEvent.change(inputs[4], { target: { value: '500' } })
    fireEvent.change(inputs[5], { target: { value: '3500' } })

    // First submit -> error keeps editing mode open
    fireEvent.click(screen.getByText('Submit EOD Entry'))
    await waitFor(() => {
      expect(screen.getByText('EOD for this date is already locked.')).toBeDefined()
      expect(screen.getByText('Submit EOD Entry')).toBeDefined()
    })

    // Second submit -> success + warning reloads into Submitted · View Only
    fireEvent.click(screen.getByText('Submit EOD Entry'))
    await waitFor(() => {
      expect(screen.getByText('EOD saved successfully')).toBeDefined()
      expect(screen.getByText(/Submitted · View Only/i)).toBeDefined()
    })
  })

  it('discards draft while staying in view-only mode and does not auto-save drafts in view-only mode', async () => {
    mockLoadDraft.mockReturnValue({ income: { dineInCash: 250 } })
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)

    const discardBtn = await screen.findByText('Discard')
    fireEvent.click(discardBtn)
    expect(mockClearDraft).toHaveBeenCalledWith(`b1_${today}`)
    expect(screen.getByText(/Not Submitted · View Only/i)).toBeDefined()
    expect(mockSaveDraft).not.toHaveBeenCalled()
  })

  it('adds, updates, and removes expenses in edit mode only', async () => {
    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    await screen.findByText('Not Submitted · View Only')
    // Category quick-add button hidden in view-only mode
    expect(screen.queryByText('+ Raw Material')).toBeNull()

    fireEvent.click(screen.getByText('Edit EOD'))
    fireEvent.click(screen.getByText('+ Raw Material'))

    const noteInput = screen.getByPlaceholderText('Note (optional)')
    fireEvent.change(noteInput, { target: { value: 'Vegetables' } })
    expect((noteInput as HTMLInputElement).value).toBe('Vegetables')

    const expenseRow = noteInput.closest('.relative') as HTMLElement
    const amountInput = expenseRow.querySelector('input[type="number"]') as HTMLInputElement
    fireEvent.change(amountInput, { target: { value: '450' } })
    expect(amountInput.value).toBe('450')

    fireEvent.click(screen.getByText('×'))
    expect(screen.queryByPlaceholderText('Note (optional)')).toBeNull()
  })

  it('pre-fills income and billing from POS data on unsubmitted date', async () => {
    const posActions = await import('@/app/actions/pos')
    vi.mocked(posActions.getPosDataForEOD).mockResolvedValueOnce({
      data: {
        dineInCash: 1000,
        dineInUpi: 2000,
        takeawayCash: 500,
        takeawayUpi: 750,
        totalBillAmount: 4250,
        billCount: 5,
        dineInCovers: 10,
        takeawayOrders: 2,
        cashCollectedAsBilled: 1500,
        upiCollectedAsBilled: 2750,
        voids: 0,
        discounts: 0,
        gstCollected: 0,
      }
    } as any)

    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} posEnabled={true} />)
    await waitFor(() => {
      expect(screen.getByDisplayValue('4250')).toBeDefined()
      expect(screen.getByDisplayValue('2000')).toBeDefined()
    })
  })

  it('does not auto-fill ops from attendance on an already-submitted EOD entry', async () => {
    const recentCreatedAt = new Date().toISOString()
    vi.mocked(eodActions.getEODByDate).mockResolvedValue({
      id: 'eod-no-ops',
      status: 'submitted',
      createdAt: recentCreatedAt,
      updatedAt: recentCreatedAt,
      income: { dineInCash: 1000, dineInUpi: 0, takeawayCash: 0, takeawayUpi: 0 },
    } as any)

    render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={mockAttendance} />)
    await waitFor(() => {
      expect(screen.getByText(/Submitted · View Only/i)).toBeDefined()
    })
    expect(screen.getAllByText('Not recorded').length).toBe(2)
    expect(screen.queryByDisplayValue('2')).toBeNull()
  })

  it('shows prompt when no branch is selected and hides Edit/Delete buttons', async () => {
    render(<EODClientPage branches={[]} categories={mockCategories} attendance={[]} isAdmin={true} isGlobalAdmin={true} />)
    expect(screen.getByText(/Please select a branch to view or enter EOD record/i)).toBeDefined()
    expect(screen.queryByText('Edit EOD')).toBeNull()
    expect(screen.queryByText('Delete EOD')).toBeNull()
  })

  it('handles Cancel Edit on an unsubmitted new entry by reloading and exiting edit mode', async () => {
    const { container } = render(<EODClientPage branches={mockBranches} categories={mockCategories} attendance={[]} />)
    fireEvent.click(await screen.findByText('Edit EOD'))
    const firstInput = container.querySelector('input[type="number"]') as HTMLInputElement
    fireEvent.change(firstInput, { target: { value: '777' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.getByText(/Not Submitted · View Only/i)).toBeDefined()
      expect((container.querySelector('input[type="number"]') as HTMLInputElement).disabled).toBe(true)
    })
  })
})
