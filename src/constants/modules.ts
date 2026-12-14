// Canonical RBAC module keys — single source of truth.
//
// Both `src/components/layout/Layout.tsx` (sidebar visibility) and
// `src/pages/stock/Roles.tsx` (permission matrix) derive from this list.
// Do not invent new keys or rename existing ones — the backend
// (`server/src/index.js`, `/api/roles` module validation) uses these exact
// camelCase strings too.
//
// 'branches', 'branchStock', 'chat', 'meeting', 'stockRequests' intentionally
// removed — company operates without a branch tier now (direct company ->
// customer flow). Their pages/routes/code stay in the repo, just no longer
// grantable via any role, so they're unreachable in the running app.
export const MODULE_KEYS = [
  'organization',
  'products',
  'companyStock',
  'users',
  'roles',
  'attendanceManagement',
  'orders',
  'expenditures',
  'customerLedger',
  'accounts',
  'sales',
  'gstReports',
  'salesReturns',
  'stockAlerts',
  'payroll',
  'notifications',
  'expiryTracking',
  'purchases',
  'leaveManagement',
  'damageTracking',
  'auditLog',
  'routeTracking',
  'salesmanStock',
  'dealerApplication',
  'paymentReceived',
  'reports',
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

// Short clarifying hint shown under a module's label in the Roles permission
// matrix — only for modules where "View" does something easy to misread: it
// reveals an extra "see everyone's data" tab alongside a self-service tab
// every user already gets for free (e.g. "My Orders" is always visible; the
// "Orders" tab showing every employee's orders only appears when this
// module's View is checked). Leaving View off keeps a role limited to just
// their own records.
export const MODULE_HINTS: Partial<Record<ModuleKey, string>> = {
  orders: 'View also shows the "Orders" tab (every employee\'s orders) next to "My Orders". Leave off for a self-service-only salesman.',
  attendanceManagement: 'View also shows the "Attendance" tab (every employee\'s attendance) next to "My Attendance". Leave off for a self-service-only salesman.',
  leaveManagement: 'View also shows everyone\'s leave requests on the Attendance Mgmt page, not just the user\'s own.',
};

// Human-readable labels for each module — used in the Roles permission
// matrix and anywhere else a friendly name is needed for a module key.
export const MODULE_LABELS: Record<string, string> = {
  organization: 'Organization',
  products: 'Products',
  companyStock: 'Company Stock',
  users: 'Employees',
  roles: 'Roles',
  attendanceManagement: 'Attendance Management',
  orders: 'Orders',
  expenditures: 'Expenditures',
  customerLedger: 'Customer Ledger',
  accounts: 'Accounts',
  sales: 'Sales',
  gstReports: 'GST Reports',
  salesReturns: 'Sales Returns',
  stockAlerts: 'Stock Alerts',
  payroll: 'Payroll',
  notifications: 'Notifications',
  expiryTracking: 'Expiry Tracking',
  purchases: 'Purchases',
  leaveManagement: 'Leave Management',
  damageTracking: 'Damage Tracking',
  auditLog: 'Audit Log',
  routeTracking: 'Route Tracking',
  salesmanStock: 'Salesman Stock',
  dealerApplication: 'Dealer Application',
  paymentReceived: 'Payment Received',
  reports: 'Reports',
};
