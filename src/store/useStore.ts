import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  User, Branch, Product, CompanyStock, BranchStock,
  Sale, SalesmanStock, StockTransfer
} from '../types';
import {
  authApi, usersApi, branchesApi, productsApi,
  companyStockApi, branchStockApi, salesmanStockApi,
  stockTransferApi, salesApi
} from '../services/api';

interface AppState {
  // Auth
  currentUser: User | null;
  isAuthenticated: boolean;
  token: string | null;

  // Data
  users: User[];
  branches: Branch[];
  products: Product[];
  companyStock: CompanyStock[];
  branchStock: BranchStock[];
  salesmanStock: SalesmanStock[];
  sales: Sale[];
  pendingSales: Sale[];
  stockTransfers: StockTransfer[];

  // Loading states
  isLoading: boolean;
  error: string | null;

  // Auth actions
  login: (email: string, password: string) => Promise<User | null>;
  logout: () => void;
  // Re-fetches the logged-in user's own record from the server. Auth state
  // is persisted client-side from whatever the user object looked like at
  // login time, so without this a role/permission change an admin makes
  // (e.g. a new Role.isFieldStaff flag) never reaches an already-logged-in
  // browser until that person explicitly logs out and back in.
  refreshCurrentUser: () => Promise<void>;

  // Data fetching
  fetchUsers: () => Promise<void>;
  fetchBranches: () => Promise<void>;
  fetchProducts: () => Promise<void>;
  fetchCompanyStock: () => Promise<void>;
  fetchBranchStock: (branchId?: string) => Promise<void>;
  fetchSalesmanStock: (salesmanId?: string) => Promise<void>;
  fetchSales: (filters?: { salesmanId?: string; branchId?: string }) => Promise<void>;
  fetchAllData: () => Promise<void>;

  // User actions
  addUser: (user: Omit<User, 'id' | 'createdAt'>) => Promise<void>;
  updateUser: (id: string, data: Partial<User>) => Promise<void>;
  // "Delete" deactivates the account (blocks login) rather than removing the
  // row — their sales/orders/attendance/audit history stays intact.
  deleteUser: (id: string) => Promise<void>;
  reactivateUser: (id: string) => Promise<void>;

  // Branch actions
  addBranch: (branch: Omit<Branch, 'id' | 'createdAt'>) => Promise<void>;
  updateBranch: (id: string, data: Partial<Branch>) => Promise<void>;
  deleteBranch: (id: string) => Promise<void>;

  // Product actions
  addProduct: (product: Omit<Product, 'id' | 'createdAt'>) => Promise<void>;
  updateProduct: (id: string, data: Partial<Product>) => Promise<void>;
  deleteProduct: (id: string) => Promise<void>;

  // Stock actions
  updateCompanyStock: (productId: string, quantity: number) => Promise<void>;
  transferStockToBranch: (productId: string, branchId: string, quantity: number, transferredBy: string) => Promise<boolean>;
  transferBranchToBranch: (productId: string, fromBranchId: string, toBranchId: string, quantity: number, transferredBy: string) => Promise<boolean>;

  // Salesman stock actions
  takeProductFromBranch: (salesmanId: string, branchId: string, productId: string, quantity: number) => Promise<boolean>;
  returnProductToBranch: (salesmanId: string, branchId: string, productId: string, quantity: number) => Promise<boolean>;

  // Sales actions
  createSale: (sale: Omit<Sale, 'id' | 'billNumber' | 'createdAt' | 'status'>) => Promise<Sale>;
  fetchPendingSales: () => Promise<void>;
  approveSale: (id: string) => Promise<Sale>;
  rejectSale: (id: string, reason: string) => Promise<Sale>;
  updateSale: (id: string, saleData: Partial<Sale>) => Promise<Sale>;

  // Helper functions
  getProductById: (id: string) => Product | undefined;
  getBranchById: (id: string) => Branch | undefined;
  getUserById: (id: string) => User | undefined;
  getBranchStock: (branchId: string) => BranchStock[];
  getSalesmanStock: (salesmanId: string) => SalesmanStock[];
  getSalesmanSales: (salesmanId: string) => Sale[];
  getBranchSales: (branchId: string) => Sale[];
  getMonthlySales: (month: number, year: number, branchId?: string, salesmanId?: string) => Sale[];

  // Clear error
  clearError: () => void;
}

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      // Initial state
      currentUser: null,
      isAuthenticated: false,
      token: null,
      users: [],
      branches: [],
      products: [],
      companyStock: [],
      branchStock: [],
      salesmanStock: [],
      sales: [],
      pendingSales: [],
      stockTransfers: [],
      isLoading: false,
      error: null,

      // Clear error
      clearError: () => set({ error: null }),

      // Auth actions
      login: async (email: string, password: string) => {
        set({ isLoading: true, error: null });
        try {
          const response = await authApi.login(email, password);
          localStorage.setItem('token', response.token);
          set({
            currentUser: response.user,
            token: response.token,
            isAuthenticated: true,
            isLoading: false
          });
          // Not fetchAllData() here — setting isAuthenticated above already
          // triggers App.tsx's effect to do that (and refreshCurrentUser()).
          // This used to also call it directly, so every login fired two
          // full fetch cycles at once (confirmed: 14 near-simultaneous
          // requests instead of 7) — harmless on a fast connection, but
          // needless duplicate load on a slow one.
          return response.user;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          return null;
        }
      },

      logout: () => {
        localStorage.removeItem('token');
        localStorage.removeItem('gps-tracking-state');
        set({
          currentUser: null,
          token: null,
          isAuthenticated: false,
          users: [],
          branches: [],
          products: [],
          companyStock: [],
          branchStock: [],
          salesmanStock: [],
          sales: [],
          pendingSales: [],
          stockTransfers: []
        });
      },

      refreshCurrentUser: async () => {
        try {
          const user = await authApi.getCurrentUser();
          set({ currentUser: user });
        } catch {
          // A 401 here already triggers apiRequest's own session-expiry
          // handling (clears storage, redirects to /login) — nothing extra
          // to do for other transient failures, just keep the cached user.
        }
      },

      // Data fetching
      fetchUsers: async () => {
        try {
          const users = await usersApi.getAll();
          set({ users });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchBranches: async () => {
        try {
          const branches = await branchesApi.getAll();
          set({ branches });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchProducts: async () => {
        try {
          const products = await productsApi.getAll();
          set({ products });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchCompanyStock: async () => {
        try {
          const companyStock = await companyStockApi.getAll();
          set({ companyStock });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchBranchStock: async (branchId?: string) => {
        try {
          const branchStock = await branchStockApi.getAll(branchId);
          set({ branchStock });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchSalesmanStock: async (salesmanId?: string) => {
        try {
          const salesmanStock = await salesmanStockApi.getAll(salesmanId);
          set({ salesmanStock });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchSales: async (filters?: { salesmanId?: string; branchId?: string }) => {
        try {
          const sales = await salesApi.getAll(filters);
          set({ sales });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      fetchAllData: async () => {
        const user = get().currentUser;
        set({ isLoading: true });
        try {
          // Only load the data the current role actually uses on the dashboard.
          // Roles scoped to their own records or their own branch fetch scoped
          // sales/stock from the server instead of the entire company dataset;
          // other pages fetch what they need on mount. Roles scoped to 'all'
          // (or with no dataScope set) still get the full dataset.
          if (user?.dataScope === 'own_records') {
            // own_records ≈ old salesman tier
            await Promise.all([
              get().fetchProducts(),
              get().fetchSalesmanStock(user.id),
              get().fetchSales({ salesmanId: user.id }),
            ]);
          } else if (user?.dataScope === 'own_branch') {
            // own_branch ≈ old branch_manager tier
            await Promise.all([
              get().fetchProducts(),
              get().fetchBranches(),
              get().fetchUsers(),
              get().fetchBranchStock(user.branchId),
              get().fetchSales({ branchId: user.branchId }),
            ]);
          } else if (user?.dataScope === 'own_team') {
            // own_team: a manager's "team" — the server already scopes
            // /api/users and /api/sales to the caller's own_team Data Scope
            // (self + direct reports), so these come back pre-filtered.
            // salesmanStock has no team-aware endpoint yet, so it's fetched
            // in full and filtered client-side in Dashboard against the
            // (already team-scoped) users list.
            await Promise.all([
              get().fetchUsers(),
              get().fetchProducts(),
              get().fetchSalesmanStock(),
              get().fetchSales(),
            ]);
          } else {
            // 'all' (or unset) — full dataset
            await Promise.all([
              get().fetchUsers(),
              get().fetchBranches(),
              get().fetchProducts(),
              get().fetchCompanyStock(),
              get().fetchBranchStock(),
              get().fetchSalesmanStock(),
              get().fetchSales()
            ]);
          }
        } finally {
          set({ isLoading: false });
        }
      },

      // User actions
      addUser: async (userData) => {
        set({ isLoading: true, error: null });
        try {
          const newUser = await usersApi.create(userData);
          set(state => ({ users: [...state.users, newUser], isLoading: false }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      updateUser: async (id, data) => {
        set({ isLoading: true, error: null });
        try {
          const updatedUser = await usersApi.update(id, data);
          set(state => ({
            users: state.users.map(u => u.id === id ? updatedUser : u),
            // Also update currentUser if the updated user is the logged-in user
            currentUser: state.currentUser?.id === id ? updatedUser : state.currentUser,
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      deleteUser: async (id) => {
        set({ isLoading: true, error: null });
        try {
          await usersApi.delete(id);
          // The row still exists (soft delete) — mark it inactive in place
          // rather than removing it, so it stays visible/reactivatable.
          set(state => ({
            users: state.users.map(u => u.id === id ? { ...u, isActive: false } : u),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      reactivateUser: async (id) => {
        set({ isLoading: true, error: null });
        try {
          const updated = await usersApi.reactivate(id);
          set(state => ({
            users: state.users.map(u => u.id === id ? updated : u),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      // Branch actions
      addBranch: async (branchData) => {
        set({ isLoading: true, error: null });
        try {
          const newBranch = await branchesApi.create(branchData);
          set(state => ({ branches: [...state.branches, newBranch], isLoading: false }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      updateBranch: async (id, data) => {
        set({ isLoading: true, error: null });
        try {
          const updatedBranch = await branchesApi.update(id, data);
          set(state => ({
            branches: state.branches.map(b => b.id === id ? updatedBranch : b),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      deleteBranch: async (id) => {
        set({ isLoading: true, error: null });
        try {
          await branchesApi.delete(id);
          set(state => ({
            branches: state.branches.filter(b => b.id !== id),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      // Product actions
      addProduct: async (productData) => {
        set({ isLoading: true, error: null });
        try {
          const newProduct = await productsApi.create(productData);
          set(state => ({ products: [...state.products, newProduct], isLoading: false }));
          // Refresh Company Stock so the new product appears on that page
          // (backend auto-creates a zero-quantity CompanyStock row).
          await get().fetchCompanyStock();
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      updateProduct: async (id, data) => {
        set({ isLoading: true, error: null });
        try {
          const updatedProduct = await productsApi.update(id, data);
          set(state => ({
            products: state.products.map(p => p.id === id ? updatedProduct : p),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      deleteProduct: async (id) => {
        set({ isLoading: true, error: null });
        try {
          await productsApi.delete(id);
          set(state => ({
            products: state.products.filter(p => p.id !== id),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      // Stock actions
      updateCompanyStock: async (productId, quantity) => {
        set({ isLoading: true, error: null });
        try {
          const updatedStock = await companyStockApi.update(productId, quantity);
          set(state => ({
            companyStock: state.companyStock.map(cs =>
              cs.productId === productId ? updatedStock : cs
            ),
            isLoading: false
          }));
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      transferStockToBranch: async (productId, branchId, quantity, transferredBy) => {
        set({ isLoading: true, error: null });
        try {
          await stockTransferApi.transferToBranch({
            productId,
            toBranchId: branchId,
            quantity,
            transferredBy
          });
          // Refresh stock data
          await Promise.all([
            get().fetchCompanyStock(),
            get().fetchBranchStock()
          ]);
          set({ isLoading: false });
          return true;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          return false;
        }
      },

      transferBranchToBranch: async (productId, fromBranchId, toBranchId, quantity, transferredBy) => {
        set({ isLoading: true, error: null });
        try {
          await stockTransferApi.transferBranchToBranch({
            productId,
            fromBranchId,
            toBranchId,
            quantity,
            transferredBy
          });
          // Refresh branch stock data
          await get().fetchBranchStock();
          set({ isLoading: false });
          return true;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          return false;
        }
      },

      // Salesman stock actions
      takeProductFromBranch: async (salesmanId, branchId, productId, quantity) => {
        set({ isLoading: true, error: null });
        try {
          await salesmanStockApi.takeStock({ salesmanId, branchId, productId, quantity });
          // Refresh stock data
          await Promise.all([
            get().fetchBranchStock(),
            get().fetchSalesmanStock()
          ]);
          set({ isLoading: false });
          return true;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          return false;
        }
      },

      returnProductToBranch: async (salesmanId, branchId, productId, quantity) => {
        set({ isLoading: true, error: null });
        try {
          await salesmanStockApi.returnStock({ salesmanId, branchId, productId, quantity });
          // Refresh stock data
          await Promise.all([
            get().fetchBranchStock(),
            get().fetchSalesmanStock()
          ]);
          set({ isLoading: false });
          return true;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          return false;
        }
      },

      // Sales actions
      createSale: async (saleData) => {
        set({ isLoading: true, error: null });
        try {
          const newSale = await salesApi.create(saleData);
          set(state => ({
            sales: [...state.sales, newSale],
            isLoading: false
          }));
          // Refresh salesman stock
          await get().fetchSalesmanStock();
          return newSale;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      fetchPendingSales: async () => {
        try {
          const pendingSales = await salesApi.getPendingSales();
          set({ pendingSales });
        } catch (error: any) {
          set({ error: error.message });
        }
      },

      approveSale: async (id) => {
        set({ isLoading: true, error: null });
        try {
          const approvedSale = await salesApi.approveSale(id);
          set(state => ({
            sales: state.sales.map(s => s.id === id ? approvedSale : s),
            pendingSales: state.pendingSales.filter(s => s.id !== id),
            isLoading: false
          }));
          return approvedSale;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      rejectSale: async (id, reason) => {
        set({ isLoading: true, error: null });
        try {
          const rejectedSale = await salesApi.rejectSale(id, reason);
          set(state => ({
            sales: state.sales.map(s => s.id === id ? rejectedSale : s),
            pendingSales: state.pendingSales.filter(s => s.id !== id),
            isLoading: false
          }));
          return rejectedSale;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      updateSale: async (id, saleData) => {
        set({ isLoading: true, error: null });
        try {
          const updatedSale = await salesApi.update(id, saleData);
          set(state => ({
            sales: state.sales.map(s => s.id === id ? updatedSale : s),
            pendingSales: state.pendingSales.map(s => s.id === id ? updatedSale : s),
            isLoading: false
          }));
          return updatedSale;
        } catch (error: any) {
          set({ error: error.message, isLoading: false });
          throw error;
        }
      },

      // Helper functions
      getProductById: (id) => get().products.find(p => p.id === id),
      getBranchById: (id) => get().branches.find(b => b.id === id),
      getUserById: (id) => get().users.find(u => u.id === id),

      getBranchStock: (branchId) => get().branchStock.filter(bs => bs.branchId === branchId),

      getSalesmanStock: (salesmanId) => get().salesmanStock.filter(ss => ss.salesmanId === salesmanId),

      getSalesmanSales: (salesmanId) => get().sales.filter(s => s.salesmanId === salesmanId),

      getBranchSales: (branchId) => get().sales.filter(s => s.branchId === branchId),

      getMonthlySales: (month, year, branchId?, salesmanId?) => {
        return get().sales.filter(s => {
          const saleDate = new Date(s.saleDate);
          const matchesMonth = saleDate.getMonth() === month && saleDate.getFullYear() === year;
          const matchesBranch = branchId ? s.branchId === branchId : true;
          const matchesSalesman = salesmanId ? s.salesmanId === salesmanId : true;
          return matchesMonth && matchesBranch && matchesSalesman;
        });
      },
    }),
    {
      name: 'stock-management-store',
      partialize: (state) => ({
        currentUser: state.currentUser,
        token: state.token,
        isAuthenticated: state.isAuthenticated,
      }),
    }
  )
);
