const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { sendMail } = require('./email');

dotenv.config();

const app = express();
const prisma = new PrismaClient();
const PORT = process.env.PORT || 3001;

// Base URL of the frontend, used to build links inside emails (password setup,
// reset, etc.). Override via APP_URL in .env for production (e.g. https://erp.dynamiccrops.com).
const APP_URL = (process.env.APP_URL || 'http://localhost:5173').replace(/\/$/, '');

// Generate a URL-safe random token for password-setup / reset links.
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Strip sensitive fields (password hash, reset token) before returning a user.
// Also flattens the dynamic role's permissions/dataScope onto the response so
// the frontend can read `user.permissions`/`user.dataScope` directly without
// knowing about the `roleRef` relation shape.
function sanitizeUser(user) {
  if (!user) return user;
  const { password, resetToken, resetTokenExpiry, roleRef, ...safe } = user;
  return {
    ...safe,
    roleId: user.roleId ?? null,
    roleName: roleRef?.name ?? null,
    permissions: roleRef?.permissions ?? {},
    dataScope: roleRef?.dataScope ?? LEGACY_DATA_SCOPE_BY_ROLE[user.role] ?? 'own_records',
    // Falls back to the legacy `role` enum for users not yet migrated to a
    // Role (see scripts/backfill-roles.js) — same fallback pattern used
    // server-side by whereFieldStaff().
    isFieldStaff: roleRef ? roleRef.isFieldStaff : user.role === 'salesman',
  };
}

// Canonical list of permission-gated modules. Keep in sync with the frontend's
// module map (src/constants/modules.ts) — these exact keys are what a Role's
// `permissions` JSON is keyed by, and what requirePermission()/the /api/roles
// validation check against.
// 'branches', 'branchStock', 'chat', 'meeting', 'stockRequests' intentionally
// removed — company operates without a branch tier now (direct company ->
// customer flow). Their routes/pages/code stay in place, just no longer
// grantable via any role, so they're fully unreachable in the running app.
const MODULE_KEYS = [
  'organization', 'products', 'companyStock',
  'users', 'roles', 'attendanceManagement', 'orders', 'expenditures',
  'customerLedger', 'accounts', 'sales', 'gstReports', 'salesReturns',
  'stockAlerts', 'payroll', 'notifications', 'expiryTracking', 'purchases',
  'leaveManagement', 'damageTracking', 'auditLog', 'routeTracking',
  'salesmanStock',
  'dealerApplication', 'paymentReceived', 'reports',
];
const PERMISSION_ACTIONS = ['view', 'create', 'edit', 'delete'];

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

async function generateNextDocNumber(tx, modelName, fieldName, prefix) {
  // Get the latest record to find the highest serial number
  const rows = await tx[modelName].findMany({
    select: { [fieldName]: true },
    orderBy: { createdAt: 'desc' },
    take: 50
  });

  let maxSerial = 0;
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);

  for (const row of rows) {
    const val = row[fieldName];
    if (!val || typeof val !== 'string') continue;
    const match = val.match(pattern);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxSerial) maxSerial = num;
    }
  }

  const nextSerial = maxSerial + 1;
  // Pad to at least 4 digits: INV-0001, PO-0001, etc.
  const padded = String(nextSerial).padStart(4, '0');
  return `${prefix}-${padded}`;
}

// Auth Middleware
const authMiddleware = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'No token provided' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    // Fresh lookup every request (no caching) — include roleRef so resolved
    // permissions/dataScope are available on req.user with no extra query.
    req.user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      include: { roleRef: true },
    });
    if (!req.user) {
      return res.status(401).json({ error: 'User not found' });
    }
    if (!req.user.isActive) {
      return res.status(401).json({ error: 'This account has been deactivated' });
    }
    next();
  } catch (error) {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// Route-level permission gate. Replaces inline `if (req.user.role !== 'x') ...`
// checks. A user with no role assigned (roleRef null — the state every
// non-stock_manager account is left in immediately after the RBAC migration)
// is denied everything, by construction (no permissions object to read).
function requirePermission(module, action) {
  return (req, res, next) => {
    if (!req.user.roleRef?.permissions?.[module]?.[action]) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    next();
  };
}

// For the small number of "owner OR permitted role" checks that depend on a
// specific record fetched mid-handler and can't be expressed as a route-level
// gate (e.g. a user editing their own expenditure vs. an approver editing
// anyone's). `ownerUserId` is the userId on the record being accessed.
function canAccessOwnOrPermitted(user, ownerUserId, module, action) {
  if (user.id === ownerUserId) return true;
  return !!user.roleRef?.permissions?.[module]?.[action];
}

// Scopes a Prisma `where` clause to what the user's role is allowed to see.
// - dataScope 'all': no filtering.
// - dataScope 'own_branch': filter by branchField directly if the model has
//   one, otherwise (ownerField + resolveBranchViaMembership) resolve the
//   user's managed branch and filter owned records to that branch's users.
// - dataScope 'own_records' (default, incl. users with no role at all):
//   filter to only the user's own records via ownerField.
// Legacy `role` enum -> implied Data Scope, for users not yet migrated to a
// Role (roleId = null — see scripts/backfill-roles.js). Pre-RBAC,
// account_manager was treated the same as stock_manager for company-wide
// access (see e.g. the old `isAdmin = ['stock_manager','account_manager']`
// checks), and branch_manager was scoped to their own branch — collapsing
// every unmigrated user to 'own_records' regardless of their actual legacy
// role wrongly restricted managers to seeing only records they personally
// created.
const LEGACY_DATA_SCOPE_BY_ROLE = {
  stock_manager: 'all',
  account_manager: 'all',
  branch_manager: 'own_branch',
  salesman: 'own_records',
};

// A manager's "team" is themselves plus every user whose managerId points at
// them — single level only (no manager-of-managers, see User.managerId).
// Always includes the manager's own id so their own records still show up
// alongside their reports'.
async function getTeamUserIds(managerId) {
  const reports = await prisma.user.findMany({ where: { managerId }, select: { id: true } });
  return [managerId, ...reports.map((r) => r.id)];
}

async function applyDataScope(where, user, { branchField, ownerField, resolveBranchViaMembership } = {}) {
  const scope = user.roleRef?.dataScope ?? LEGACY_DATA_SCOPE_BY_ROLE[user.role] ?? 'own_records';
  if (scope === 'all') return where;
  // own_team: restrict to the manager's own records plus their direct
  // reports' — only meaningful via an ownerField (there's no team-level
  // branch concept), so fall through to the own_records/branch handling
  // below if this model has no ownerField to filter on.
  if (scope === 'own_team' && ownerField) {
    where[ownerField] = { in: await getTeamUserIds(user.id) };
    return where;
  }
  // own_records: prefer the most precise restriction available (the user's
  // own records). Only fall back to a branch-level filter if no ownerField
  // was given for this model — never leave `where` unfiltered when a
  // restrictive scope is in effect just because the ideal option is missing.
  if (scope === 'own_records' && ownerField) {
    where[ownerField] = user.id;
    return where;
  }
  // own_branch (or own_records falling back): restrict to the user's branch.
  if (branchField) {
    where[branchField] = user.branchId;
    return where;
  }
  if (ownerField && resolveBranchViaMembership) {
    const managedBranchId = await getManagedBranchId(user.id);
    const ids = managedBranchId ? await getBranchUserIds(managedBranchId) : [];
    where[ownerField] = { in: ids };
    return where;
  }
  if (ownerField) where[ownerField] = user.id;
  return where;
}

// Matches users who can currently do `module.action` — driven by what each
// role's permission matrix actually grants, so any role qualifies regardless
// of how it's named or scoped (Data Scope is about how much data a role can
// see, not what type of employee it is — a role literally named "salesman"
// with Data Scope left on "all" would silently vanish from these lists under
// the old dataScope-based check). Falls back to the legacy `role` enum for
// users the RBAC backfill deliberately left with roleId = null (see
// scripts/backfill-roles.js) — without it these queries return nothing for
// anyone not yet manually reassigned a Role. Remove the fallback once every
// user has been migrated to a Role.
async function whereModulePermission(module, action, legacyRoles = []) {
  const roles = await prisma.role.findMany({ select: { id: true, permissions: true } });
  const roleIds = roles.filter((r) => r.permissions?.[module]?.[action]).map((r) => r.id);
  return {
    OR: [
      { roleId: { in: roleIds } },
      { AND: [{ roleId: null }, { role: { in: legacyRoles } }] },
    ],
  };
}

// Matches users who are field staff (salesmen) — driven by the dedicated
// Role.isFieldStaff flag, not permissions. A permission-matrix check (like
// whereModulePermission) breaks for this specifically because an
// Administrator role grants every permission, including ones a field-staff
// check would key off of, so admins would wrongly show up as "salesmen" too.
// Falls back to the legacy `role` enum for users not yet migrated to a Role.
async function whereFieldStaff() {
  const roles = await prisma.role.findMany({ where: { isFieldStaff: true }, select: { id: true } });
  return {
    OR: [
      { roleId: { in: roles.map((r) => r.id) } },
      { AND: [{ roleId: null }, { role: 'salesman' }] },
    ],
  };
}

// ==================== AUTH ROUTES ====================

// Login
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await prisma.user.findUnique({
      where: { email },
      include: { branch: true, roleRef: true }
    });

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!user.isActive) {
      return res.status(401).json({ error: 'This account has been deactivated. Contact your administrator.' });
    }

    const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });

    // Audit log for login
    createAuditLog(user.id, 'LOGIN', 'User', user.id, null, { email: user.email }, req.ip);

    res.json({ user: sanitizeUser(user), token });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get current user
app.get('/api/auth/me', authMiddleware, async (req, res) => {
  res.json(sanitizeUser(req.user));
});

// Forgot password — emails a one-time reset link (valid 1 hour) rather than a
// temporary password, so the user sets their own password directly on the
// set-password page instead of having to log in with a system-generated one
// first. Always returns a generic success so the endpoint can't be used to
// discover which emails have accounts.
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = (req.body.email || '').trim();
    const genericMessage = 'If an account with that email exists, a password reset link has been sent to it.';

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      const resetToken = generateToken();
      const resetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000);
      await prisma.user.update({
        where: { id: user.id },
        data: { resetToken, resetTokenExpiry },
      });

      const resetUrl = `${APP_URL}/set-password/${resetToken}`;

      await sendMail({
        to: user.email,
        subject: 'Reset your DynamicIndia ERP password',
        text:
          `Hello ${user.name},\n\n` +
          `A password reset was requested for your DynamicIndia ERP account.\n\n` +
          `Reset your password using the link below (valid for 1 hour):\n` +
          `${resetUrl}\n\n` +
          `If you did not request this, you can safely ignore this email — your password will not change.`,
      });

      createAuditLog(user.id, 'PASSWORD_RESET', 'User', user.id, null, { email: user.email }, req.ip);
    }

    res.json({ message: genericMessage });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Change password — for a logged-in user. Requires the current password.
app.post('/api/auth/change-password', authMiddleware, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const isValid = await bcrypt.compare(currentPassword, req.user.password);
    if (!isValid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: req.user.id },
      data: { password: hashed, mustChangePassword: false, resetToken: null, resetTokenExpiry: null },
    });

    createAuditLog(req.user.id, 'PASSWORD_CHANGE', 'User', req.user.id, null, null, req.ip);

    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Verify a password-setup / reset token (used by the set-password page to show
// the account email and validate the link before the user submits).
app.get('/api/auth/set-password/:token', async (req, res) => {
  try {
    const user = await prisma.user.findFirst({
      where: { resetToken: req.params.token, resetTokenExpiry: { gt: new Date() } },
      select: { email: true, name: true },
    });
    if (!user) {
      return res.status(400).json({ valid: false, error: 'This link is invalid or has expired.' });
    }
    res.json({ valid: true, email: user.email, name: user.name });
  } catch (error) {
    res.status(500).json({ valid: false, error: error.message });
  }
});

// Set a password from a setup / reset link token.
app.post('/api/auth/set-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Token and new password are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const user = await prisma.user.findFirst({
      where: { resetToken: token, resetTokenExpiry: { gt: new Date() } },
    });
    if (!user) {
      return res.status(400).json({ error: 'This link is invalid or has expired.' });
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashed, mustChangePassword: false, resetToken: null, resetTokenExpiry: null },
    });

    createAuditLog(user.id, 'PASSWORD_SET', 'User', user.id, null, { email: user.email }, req.ip);

    res.json({ message: 'Password set successfully. You can now log in.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== USER ROUTES ====================

// Get all users
app.get('/api/users', authMiddleware, requirePermission('users', 'view'), async (req, res) => {
  try {
    // Scope to the viewer's Data Scope — 'own_team' managers see themselves
    // plus their direct reports only, not the whole company roster.
    const usersWhere = await applyDataScope({}, req.user, { ownerField: 'id', branchField: 'branchId' });
    const users = await prisma.user.findMany({
      where: usersWhere,
      include: { branch: true, roleRef: true },
      orderBy: { createdAt: 'desc' }
    });
    res.json(users.map(sanitizeUser));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create user
app.post('/api/users', authMiddleware, requirePermission('users', 'create'), async (req, res) => {
  try {
    const { password, ...userData } = req.body;
    // Password is optional: if the admin leaves it blank, we create the account
    // with a random unusable password and let the user set their own via the
    // emailed setup link.
    const hashedPassword = await bcrypt.hash(password || generateToken(), 10);

    // Only allow known User model fields
    const allowedFields = [
      'name', 'email', 'phone', 'roleId', 'branchId', 'managerId',
      'profilePhoto', 'employeeCode', 'aadharCard', 'aadharCardDoc',
      'panCard', 'panCardDoc', 'bloodGroup', 'emergencyContact',
      'monthlySalary', 'monthlyTarget', 'bankName', 'bankAccountNo', 'bankAccountHolder',
      'bankIfscCode', 'bankBranchName', 'bankPassbookDoc',
      'dateOfJoining', 'pfNo', 'esicNo', 'uanNo', 'licenseNo',
      'medicalInsurance', 'designation', 'location',
      'basicSalary', 'houseRentAllowance', 'conveyanceAllowance',
      'medicalAllowance', 'uniformAllowance', 'educationAllowance',
      'ltaAllowance', 'specialAllowance', 'pfDeduction'
    ];

    const cleanData = {};
    for (const [key, value] of Object.entries(userData)) {
      if (!allowedFields.includes(key)) continue;
      if (value === '' || value === undefined || value === null) {
        continue; // skip empty — let DB use defaults/null
      }
      cleanData[key] = value;
    }

    // Validate roleId, if provided, references a real role
    if (cleanData.roleId) {
      const role = await prisma.role.findUnique({ where: { id: cleanData.roleId } });
      if (!role) {
        return res.status(400).json({ error: 'Invalid role' });
      }
    }

    // Validate managerId, if provided, references a real user
    if (cleanData.managerId) {
      const manager = await prisma.user.findUnique({ where: { id: cleanData.managerId } });
      if (!manager) {
        return res.status(400).json({ error: 'Invalid manager' });
      }
    }

    // Convert dateOfJoining string to Date if present
    if (cleanData.dateOfJoining) {
      cleanData.dateOfJoining = new Date(cleanData.dateOfJoining);
    }

    // Convert numeric fields from string if needed
    const numericFields = ['monthlySalary', 'monthlyTarget', 'basicSalary', 'houseRentAllowance', 'conveyanceAllowance',
      'medicalAllowance', 'uniformAllowance', 'educationAllowance', 'ltaAllowance', 'specialAllowance', 'pfDeduction'];
    for (const field of numericFields) {
      if (cleanData[field] !== undefined && cleanData[field] !== null) {
        const num = parseFloat(cleanData[field]);
        cleanData[field] = isNaN(num) ? undefined : num;
      }
    }

    // Create a first-time password-setup token (valid 7 days) so the new user
    // can set their own password via an emailed link.
    const setupToken = generateToken();
    const setupTokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const user = await prisma.user.create({
      data: {
        ...cleanData,
        password: hashedPassword,
        resetToken: setupToken,
        resetTokenExpiry: setupTokenExpiry,
        mustChangePassword: true,
      },
      include: { branch: true, roleRef: true }
    });
    const setupUrl = `${APP_URL}/set-password/${setupToken}`;

    // Email the new user a link to set their own password.
    const emailResult = await sendMail({
      to: user.email,
      subject: 'Welcome to DynamicIndia ERP — set your password',
      text:
        `Hello ${user.name},\n\n` +
        `An account has been created for you on DynamicIndia ERP.\n\n` +
        `Please set your password using the link below (valid for 7 days):\n` +
        `${setupUrl}\n\n` +
        `After setting your password, log in at ${APP_URL}/login with your email: ${user.email}\n\n` +
        `Thank you!`,
    });

    // Audit log
    createAuditLog(req.user.id, 'CREATE', 'User', user.id, null, { name: user.name, email: user.email, roleId: user.roleId }, req.ip);

    // Return the setup link so the admin UI can also share it directly (useful
    // when email delivery is not configured).
    res.status(201).json({ ...sanitizeUser(user), setupUrl, emailSent: emailResult.sent });
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(400).json({ error: `A user with this ${error.meta?.target?.[0] || 'value'} already exists` });
    }
    res.status(500).json({ error: error.message });
  }
});

// Update user
app.put('/api/users/:id', authMiddleware, requirePermission('users', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { password, ...userData } = req.body;

    // Only allow known User model fields
    const allowedFields = [
      'name', 'email', 'phone', 'roleId', 'branchId', 'managerId',
      'profilePhoto', 'employeeCode', 'aadharCard', 'aadharCardDoc',
      'panCard', 'panCardDoc', 'bloodGroup', 'emergencyContact',
      'monthlySalary', 'monthlyTarget', 'bankName', 'bankAccountNo', 'bankAccountHolder',
      'bankIfscCode', 'bankBranchName', 'bankPassbookDoc',
      'dateOfJoining', 'pfNo', 'esicNo', 'uanNo', 'licenseNo',
      'medicalInsurance', 'designation', 'location',
      'basicSalary', 'houseRentAllowance', 'conveyanceAllowance',
      'medicalAllowance', 'uniformAllowance', 'educationAllowance',
      'ltaAllowance', 'specialAllowance', 'pfDeduction'
    ];

    const cleanData = {};
    for (const [key, value] of Object.entries(userData)) {
      if (!allowedFields.includes(key)) continue;
      if (value === '' || value === undefined || value === null) {
        // For required fields skip empty, for optional set null to clear
        if (!['name', 'email', 'phone'].includes(key)) {
          cleanData[key] = null;
        }
        continue;
      }
      cleanData[key] = value;
    }

    // Validate roleId, if provided, references a real role
    if (cleanData.roleId) {
      const role = await prisma.role.findUnique({ where: { id: cleanData.roleId } });
      if (!role) {
        return res.status(400).json({ error: 'Invalid role' });
      }
    }

    // managerId: single-level team hierarchy only — a user can't report to
    // themselves, and can't report to someone who (directly) reports to them.
    if (cleanData.managerId) {
      if (cleanData.managerId === id) {
        return res.status(400).json({ error: 'A user cannot report to themselves' });
      }
      const prospectiveManager = await prisma.user.findUnique({ where: { id: cleanData.managerId }, select: { managerId: true } });
      if (!prospectiveManager) {
        return res.status(400).json({ error: 'Invalid manager' });
      }
      if (prospectiveManager.managerId === id) {
        return res.status(400).json({ error: 'Cannot assign a manager who reports to this user' });
      }
    }

    // Convert dateOfJoining string to Date if present
    if (cleanData.dateOfJoining) {
      cleanData.dateOfJoining = new Date(cleanData.dateOfJoining);
    }

    // Convert numeric fields
    const numericFields = ['monthlySalary', 'monthlyTarget', 'basicSalary', 'houseRentAllowance', 'conveyanceAllowance',
      'medicalAllowance', 'uniformAllowance', 'educationAllowance', 'ltaAllowance', 'specialAllowance', 'pfDeduction'];
    for (const field of numericFields) {
      if (cleanData[field] !== undefined && cleanData[field] !== null) {
        const num = parseFloat(cleanData[field]);
        cleanData[field] = isNaN(num) ? null : num;
      }
    }

    if (password) {
      cleanData.password = await bcrypt.hash(password, 10);
    }

    const user = await prisma.user.update({
      where: { id },
      data: cleanData,
      include: { branch: true, roleRef: true }
    });

    // Audit log
    createAuditLog(req.user.id, 'UPDATE', 'User', id, null, { name: user.name, roleId: user.roleId }, req.ip);

    res.json(sanitizeUser(user));
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(400).json({ error: `A user with this ${error.meta?.target?.[0] || 'value'} already exists` });
    }
    res.status(500).json({ error: error.message });
  }
});

// Delete user — soft delete. This account has sales/orders/attendance/audit
// history hanging off it (a hard delete would fail on the foreign keys, or
// worse, cascade and wipe that history), so "delete" deactivates it instead:
// login is blocked, but every record referencing this user stays intact and
// keeps showing their name in reports exactly as before.
app.delete('/api/users/:id', authMiddleware, requirePermission('users', 'delete'), async (req, res) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.update({ where: { id }, data: { isActive: false } });

    createAuditLog(req.user.id, 'DEACTIVATE', 'User', id, null, { name: user.name }, req.ip);

    res.json({ message: 'User deactivated' });
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'User not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Reactivate a previously deactivated user
app.put('/api/users/:id/reactivate', authMiddleware, requirePermission('users', 'delete'), async (req, res) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.update({ where: { id }, data: { isActive: true } });

    createAuditLog(req.user.id, 'REACTIVATE', 'User', id, null, { name: user.name }, req.ip);

    res.json(sanitizeUser(user));
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'User not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// ==================== ROLE ROUTES ====================

// List roles, each with its assigned user count
app.get('/api/roles', authMiddleware, requirePermission('roles', 'view'), async (req, res) => {
  try {
    const roles = await prisma.role.findMany({
      include: { _count: { select: { users: true } } },
      orderBy: { createdAt: 'asc' },
    });
    res.json(roles.map(r => ({ ...r, userCount: r._count.users, _count: undefined })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Users with no role assigned — the post-migration/new-employee punch list
app.get('/api/roles/unassigned-users', authMiddleware, requirePermission('roles', 'view'), async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      where: { roleId: null },
      include: { branch: true },
      orderBy: { createdAt: 'asc' },
    });
    res.json(users.map(sanitizeUser));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Validate/clean an incoming permissions object against the canonical module
// list so a typo'd module key can't silently create a permission nobody checks.
function cleanPermissions(input) {
  const out = {};
  for (const module of MODULE_KEYS) {
    const actions = input?.[module] || {};
    out[module] = {};
    for (const action of PERMISSION_ACTIONS) {
      out[module][action] = !!actions[action];
    }
  }
  return out;
}

app.post('/api/roles', authMiddleware, requirePermission('roles', 'create'), async (req, res) => {
  try {
    const { name, description, dataScope, permissions, isFieldStaff } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Role name is required' });
    }
    if (!['all', 'own_branch', 'own_team', 'own_records'].includes(dataScope)) {
      return res.status(400).json({ error: 'Invalid dataScope' });
    }
    const role = await prisma.role.create({
      data: {
        name: name.trim(),
        description: description || null,
        dataScope,
        permissions: cleanPermissions(permissions),
        isFieldStaff: !!isFieldStaff,
      },
    });
    createAuditLog(req.user.id, 'CREATE', 'Role', role.id, null, { name: role.name }, req.ip);
    res.status(201).json(role);
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(400).json({ error: 'A role with this name already exists' });
    }
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/roles/:id', authMiddleware, requirePermission('roles', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.role.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Role not found' });

    const { name, description, dataScope, permissions, isFieldStaff } = req.body;
    if (!['all', 'own_branch', 'own_team', 'own_records'].includes(dataScope)) {
      return res.status(400).json({ error: 'Invalid dataScope' });
    }
    const cleaned = cleanPermissions(permissions);

    // Self-lockout guard: if this is the role the acting admin currently
    // holds, refuse a save that would strip their own ability to manage roles.
    if (req.user.roleId === id && !(cleaned.roles.view && cleaned.roles.edit)) {
      return res.status(400).json({ error: 'You cannot remove your own role-management access from the role you are currently assigned.' });
    }
    if (existing.isSystem && (name !== undefined && name.trim() !== existing.name)) {
      return res.status(400).json({ error: 'The Administrator role cannot be renamed' });
    }

    const role = await prisma.role.update({
      where: { id },
      data: {
        name: existing.isSystem ? existing.name : (name?.trim() || existing.name),
        description: description ?? existing.description,
        dataScope,
        permissions: cleaned,
        isFieldStaff: isFieldStaff === undefined ? existing.isFieldStaff : !!isFieldStaff,
      },
    });
    createAuditLog(req.user.id, 'UPDATE', 'Role', role.id, existing, role, req.ip);
    res.json(role);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/roles/:id', authMiddleware, requirePermission('roles', 'delete'), async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.role.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Role not found' });
    if (existing.isSystem) {
      return res.status(400).json({ error: 'The Administrator role cannot be deleted' });
    }
    const usersWithRole = await prisma.user.count({ where: { roleId: id } });
    if (usersWithRole > 0) {
      return res.status(400).json({ error: `Cannot delete: ${usersWithRole} user(s) still have this role. Reassign them first.` });
    }
    await prisma.role.delete({ where: { id } });
    createAuditLog(req.user.id, 'DELETE', 'Role', id, existing, null, req.ip);
    res.json({ message: 'Role deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Bulk-assign a role to multiple users at once — the fast path for the admin
// working through the "users with no role" list right after migration.
app.post('/api/roles/:id/assign', authMiddleware, requirePermission('roles', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { userIds } = req.body;
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ error: 'userIds must be a non-empty array' });
    }
    const role = await prisma.role.findUnique({ where: { id } });
    if (!role) return res.status(404).json({ error: 'Role not found' });

    const result = await prisma.user.updateMany({
      where: { id: { in: userIds } },
      data: { roleId: id },
    });
    createAuditLog(req.user.id, 'UPDATE', 'User', null, null, { bulkRoleAssign: id, count: result.count }, req.ip);
    res.json({ assigned: result.count });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== BRANCH ROUTES ====================

// Get all branches
app.get('/api/branches', authMiddleware, requirePermission('branches', 'view'), async (req, res) => {
  try {
    const branches = await prisma.branch.findMany({
      include: { manager: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(branches);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create branch
app.post('/api/branches', authMiddleware, requirePermission('branches', 'create'), async (req, res) => {
  try {
    const branch = await prisma.branch.create({
      data: req.body,
      include: { manager: { select: { id: true, name: true, email: true } } }
    });

    createAuditLog(req.user.id, 'CREATE', 'Branch', branch.id, null, { name: branch.name }, req.ip);

    res.status(201).json(branch);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update branch
app.put('/api/branches/:id', authMiddleware, requirePermission('branches', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const branch = await prisma.branch.update({
      where: { id },
      data: req.body,
      include: { manager: { select: { id: true, name: true, email: true } } }
    });

    createAuditLog(req.user.id, 'UPDATE', 'Branch', id, null, { name: branch.name }, req.ip);

    res.json(branch);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete branch
app.delete('/api/branches/:id', authMiddleware, requirePermission('branches', 'delete'), async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.branch.delete({ where: { id } });

    createAuditLog(req.user.id, 'DELETE', 'Branch', id, null, null, req.ip);

    res.json({ message: 'Branch deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== PRODUCT ROUTES ====================

// Get all products — self-service, not gated by the 'products' permission
// (that guards managing the catalog). Placing an order requires seeing what's
// available to order, same reasoning as POST /api/orders being ungated: a
// salesman's role rarely grants 'products' view, which otherwise leaves the
// New Order product list empty for them with no way to fix it short of
// handing them full catalog-management rights.
app.get('/api/products', authMiddleware, async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      orderBy: { createdAt: 'desc' },
      include: { batches: true }
    });
    // Flatten first batch info onto product for frontend compatibility
    const result = products.map(p => {
      const batch = p.batches && p.batches.length > 0 ? p.batches[0] : null;
      return {
        ...p,
        batchNo: batch ? batch.batchNo : null,
        mfgDate: batch ? batch.mfgDate : null
      };
    });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create product
app.post('/api/products', authMiddleware, requirePermission('products', 'create'), async (req, res) => {
  try {
    const { name, sku, category, price, mrp, unit, caseQty, gstRate, description, expDate, reorderPoint, batchNo, mfgDate } = req.body;
    const productData = { name, sku, category, price, unit, caseQty: caseQty || 1, gstRate: gstRate || 5 };
    if (mrp !== undefined && mrp !== null) productData.mrp = mrp;
    if (description) productData.description = description;
    if (expDate) productData.expDate = new Date(expDate);
    if (reorderPoint !== undefined) productData.reorderPoint = reorderPoint;

    const product = await prisma.product.create({ data: productData });

    // Auto-create a zero-quantity CompanyStock row so new products show up on
    // the Company Stock page immediately (where the grid is driven by CompanyStock rows).
    try {
      await prisma.companyStock.create({ data: { productId: product.id, quantity: 0 } });
    } catch (stockErr) {
      console.error('CompanyStock auto-create failed:', stockErr.message);
    }

    // If batchNo provided, also create a ProductBatch record
    if (batchNo) {
      await prisma.productBatch.create({
        data: {
          productId: product.id,
          batchNo,
          mfgDate: mfgDate ? new Date(mfgDate) : null,
          expDate: expDate ? new Date(expDate) : new Date(),
          quantity: 0
        }
      });
    }

    // Return product with flattened batch info
    const full = await prisma.product.findUnique({
      where: { id: product.id },
      include: { batches: true }
    });
    const batch = full.batches && full.batches.length > 0 ? full.batches[0] : null;
    const result = { ...full, batchNo: batch ? batch.batchNo : null, mfgDate: batch ? batch.mfgDate : null };

    createAuditLog(req.user.id, 'CREATE', 'Product', product.id, null, { name: product.name, sku: product.sku }, req.ip);

    res.status(201).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update product
app.put('/api/products/:id', authMiddleware, requirePermission('products', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, sku, category, price, mrp, unit, caseQty, gstRate, description, expDate, reorderPoint, batchNo, mfgDate } = req.body;
    const productData = {};
    if (name !== undefined) productData.name = name;
    if (sku !== undefined) productData.sku = sku;
    if (category !== undefined) productData.category = category;
    if (price !== undefined) productData.price = price;
    if (mrp !== undefined) productData.mrp = mrp;
    if (unit !== undefined) productData.unit = unit;
    if (caseQty !== undefined) productData.caseQty = caseQty;
    if (gstRate !== undefined) productData.gstRate = gstRate;
    if (description !== undefined) productData.description = description;
    if (expDate !== undefined) productData.expDate = expDate ? new Date(expDate) : null;
    if (reorderPoint !== undefined) productData.reorderPoint = reorderPoint;

    const product = await prisma.product.update({
      where: { id },
      data: productData
    });

    // Update or create ProductBatch if batchNo provided
    if (batchNo) {
      const existingBatch = await prisma.productBatch.findFirst({
        where: { productId: id }
      });
      if (existingBatch) {
        await prisma.productBatch.update({
          where: { id: existingBatch.id },
          data: {
            batchNo,
            mfgDate: mfgDate ? new Date(mfgDate) : null,
            expDate: expDate ? new Date(expDate) : existingBatch.expDate
          }
        });
      } else {
        await prisma.productBatch.create({
          data: {
            productId: id,
            batchNo,
            mfgDate: mfgDate ? new Date(mfgDate) : null,
            expDate: expDate ? new Date(expDate) : new Date(),
            quantity: 0
          }
        });
      }
    }

    const full = await prisma.product.findUnique({
      where: { id },
      include: { batches: true }
    });
    const batch0 = full.batches && full.batches.length > 0 ? full.batches[0] : null;
    const result = { ...full, batchNo: batch0 ? batch0.batchNo : null, mfgDate: batch0 ? batch0.mfgDate : null };

    createAuditLog(req.user.id, 'UPDATE', 'Product', id, null, { name: product.name }, req.ip);

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete product
app.delete('/api/products/:id', authMiddleware, requirePermission('products', 'delete'), async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.product.delete({ where: { id } });

    createAuditLog(req.user.id, 'DELETE', 'Product', id, null, null, req.ip);

    res.json({ message: 'Product deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== COMPANY STOCK ROUTES ====================

// Get company stock
app.get('/api/company-stock', authMiddleware, requirePermission('companyStock', 'view'), async (req, res) => {
  try {
    // Backfill: ensure every product has a CompanyStock row so newly added
    // products (including legacy ones created before auto-creation) appear here.
    const productsWithoutStock = await prisma.product.findMany({
      where: { companyStock: null },
      select: { id: true },
    });
    if (productsWithoutStock.length > 0) {
      await prisma.companyStock.createMany({
        data: productsWithoutStock.map(p => ({ productId: p.id, quantity: 0 })),
        skipDuplicates: true,
      });
    }

    const stock = await prisma.companyStock.findMany({
      include: { product: true }
    });
    res.json(stock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update company stock
app.put('/api/company-stock/:productId', authMiddleware, requirePermission('companyStock', 'edit'), async (req, res) => {
  try {
    const { productId } = req.params;
    const { quantity } = req.body;

    const stock = await prisma.companyStock.upsert({
      where: { productId },
      update: { quantity, lastUpdated: new Date() },
      create: { productId, quantity },
      include: { product: true }
    });
    res.json(stock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== BRANCH STOCK ROUTES ====================

// Get branch stock
app.get('/api/branch-stock', authMiddleware, async (req, res) => {
  try {
    const { branchId } = req.query;
    const where = branchId ? { branchId } : {};

    const stock = await prisma.branchStock.findMany({
      where,
      include: { product: true, branch: true }
    });
    res.json(stock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update branch stock
app.put('/api/branch-stock', authMiddleware, requirePermission('branchStock', 'edit'), async (req, res) => {
  try {
    const { branchId, productId, quantity } = req.body;

    const stock = await prisma.branchStock.upsert({
      where: { branchId_productId: { branchId, productId } },
      update: { quantity, lastUpdated: new Date() },
      create: { branchId, productId, quantity },
      include: { product: true, branch: true }
    });
    res.json(stock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== SALESMAN STOCK ROUTES ====================

// Get salesman stock
// Self-service endpoint: viewing your OWN held stock needs no permission —
// same treatment as "My Orders" — so a salesman's dashboard/stock views
// never 403 just because their role wasn't explicitly granted salesmanStock
// view. Seeing another salesman's stock still requires that permission.
app.get('/api/salesman-stock', authMiddleware, async (req, res) => {
  try {
    const { salesmanId } = req.query;
    const canViewAll = !!req.user.roleRef?.permissions?.salesmanStock?.view;
    let where;
    if (!canViewAll) {
      where = { salesmanId: req.user.id };
    } else {
      where = salesmanId ? { salesmanId } : {};
    }

    const stock = await prisma.salesmanStock.findMany({
      where,
      include: { product: true, salesman: { select: { id: true, name: true } }, branch: true }
    });
    res.json(stock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Take stock (salesman takes from branch)
app.post('/api/salesman-stock/take', authMiddleware, requirePermission('salesmanStock', 'create'), async (req, res) => {
  try {
    const { salesmanId, branchId, productId, quantity } = req.body;

    // Start transaction
    const result = await prisma.$transaction(async (tx) => {
      // Check branch stock
      const branchStock = await tx.branchStock.findUnique({
        where: { branchId_productId: { branchId, productId } }
      });

      if (!branchStock || branchStock.quantity < quantity) {
        throw new Error('Insufficient branch stock');
      }

      // Reduce branch stock
      await tx.branchStock.update({
        where: { branchId_productId: { branchId, productId } },
        data: { quantity: branchStock.quantity - quantity, lastUpdated: new Date() }
      });

      // Add to salesman stock
      const salesmanStock = await tx.salesmanStock.upsert({
        where: { salesmanId_productId: { salesmanId, productId } },
        update: { quantity: { increment: quantity }, takenDate: new Date() },
        create: { salesmanId, branchId, productId, quantity },
        include: { product: true }
      });

      return salesmanStock;
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Return stock (salesman returns to branch)
app.post('/api/salesman-stock/return', authMiddleware, requirePermission('salesmanStock', 'create'), async (req, res) => {
  try {
    const { salesmanId, branchId, productId, quantity } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      // Check salesman stock
      const salesmanStock = await tx.salesmanStock.findUnique({
        where: { salesmanId_productId: { salesmanId, productId } }
      });

      if (!salesmanStock || salesmanStock.quantity < quantity) {
        throw new Error('Insufficient salesman stock');
      }

      // Reduce salesman stock
      if (salesmanStock.quantity === quantity) {
        await tx.salesmanStock.delete({
          where: { salesmanId_productId: { salesmanId, productId } }
        });
      } else {
        await tx.salesmanStock.update({
          where: { salesmanId_productId: { salesmanId, productId } },
          data: { quantity: salesmanStock.quantity - quantity }
        });
      }

      // Add to branch stock
      await tx.branchStock.upsert({
        where: { branchId_productId: { branchId, productId } },
        update: { quantity: { increment: quantity }, lastUpdated: new Date() },
        create: { branchId, productId, quantity }
      });

      return { message: 'Stock returned successfully' };
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== STOCK TRANSFER ROUTES ====================

// Transfer stock from company to branch
app.post('/api/stock-transfer/to-branch', authMiddleware, async (req, res) => {
  try {
    const { productId, toBranchId, quantity, transferredBy } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      // Check company stock
      const companyStock = await tx.companyStock.findUnique({
        where: { productId }
      });

      if (!companyStock || companyStock.quantity < quantity) {
        throw new Error('Insufficient company stock');
      }

      // Reduce company stock
      await tx.companyStock.update({
        where: { productId },
        data: { quantity: companyStock.quantity - quantity, lastUpdated: new Date() }
      });

      // Add to branch stock
      await tx.branchStock.upsert({
        where: { branchId_productId: { branchId: toBranchId, productId } },
        update: { quantity: { increment: quantity }, lastUpdated: new Date() },
        create: { branchId: toBranchId, productId, quantity }
      });

      // Create transfer record
      const transfer = await tx.stockTransfer.create({
        data: {
          productId,
          toBranchId,
          quantity,
          transferredBy,
          status: 'completed'
        },
        include: { product: true }
      });

      return transfer;
    });

    createAuditLog(req.user.id, 'CREATE', 'StockTransfer', result.id, null, { productId, toBranchId, quantity, type: 'company-to-branch' }, req.ip);

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Transfer stock from branch to branch
app.post('/api/stock-transfer/branch-to-branch', authMiddleware, async (req, res) => {
  try {
    const { productId, fromBranchId, toBranchId, quantity, transferredBy } = req.body;

    if (fromBranchId === toBranchId) {
      return res.status(400).json({ error: 'Source and destination branches cannot be the same' });
    }

    const result = await prisma.$transaction(async (tx) => {
      // Check source branch stock
      const fromBranchStock = await tx.branchStock.findUnique({
        where: { branchId_productId: { branchId: fromBranchId, productId } }
      });

      if (!fromBranchStock || fromBranchStock.quantity < quantity) {
        throw new Error('Insufficient stock in source branch');
      }

      // Reduce source branch stock
      await tx.branchStock.update({
        where: { branchId_productId: { branchId: fromBranchId, productId } },
        data: { quantity: fromBranchStock.quantity - quantity, lastUpdated: new Date() }
      });

      // Add to destination branch stock
      await tx.branchStock.upsert({
        where: { branchId_productId: { branchId: toBranchId, productId } },
        update: { quantity: { increment: quantity }, lastUpdated: new Date() },
        create: { branchId: toBranchId, productId, quantity }
      });

      // Create transfer record
      const transfer = await tx.stockTransfer.create({
        data: {
          productId,
          fromBranchId,
          toBranchId,
          quantity,
          transferredBy,
          status: 'completed'
        },
        include: { product: true, fromBranch: true }
      });

      // Get updated stock levels for both branches
      const updatedFromStock = await tx.branchStock.findUnique({
        where: { branchId_productId: { branchId: fromBranchId, productId } },
        include: { branch: true }
      });
      const updatedToStock = await tx.branchStock.findUnique({
        where: { branchId_productId: { branchId: toBranchId, productId } },
        include: { branch: true }
      });

      return {
        transfer,
        fromBranchStock: updatedFromStock,
        toBranchStock: updatedToStock
      };
    });

    createAuditLog(req.user.id, 'CREATE', 'StockTransfer', result.transfer.id, null, { productId, fromBranchId, toBranchId, quantity, type: 'branch-to-branch' }, req.ip);

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get stock transfer history
app.get('/api/stock-transfers', authMiddleware, async (req, res) => {
  try {
    const { branchId, productId } = req.query;
    const where = {};
    if (branchId) {
      where.OR = [
        { fromBranchId: branchId },
        { toBranchId: branchId }
      ];
    }
    if (productId) where.productId = productId;

    const transfers = await prisma.stockTransfer.findMany({
      where,
      include: {
        product: true,
        fromBranch: true,
        transferredByUser: { select: { id: true, name: true } }
      },
      orderBy: { transferDate: 'desc' }
    });
    res.json(transfers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== SALES ROUTES ====================

// Get all sales
app.get('/api/sales', authMiddleware, async (req, res) => {
  try {
    const { salesmanId, branchId } = req.query;
    // Scope to the viewer's Data Scope first (all / own_branch / own_team /
    // own_records), then let an explicit filter further narrow it — never
    // let a query param escape the caller's own scope.
    let where = await applyDataScope({}, req.user, { ownerField: 'salesmanId', branchField: 'branchId' });
    if (salesmanId && (!where.salesmanId || where.salesmanId === salesmanId || where.salesmanId?.in?.includes(salesmanId))) {
      where.salesmanId = salesmanId;
    }
    if (branchId && (!where.branchId || where.branchId === branchId)) where.branchId = branchId;

    const sales = await prisma.sale.findMany({
      where,
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(sales);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create sale
app.post('/api/sales', authMiddleware, async (req, res) => {
  try {
    const { items, amountPaid = 0, ...saleData } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      // Generate serial-wise invoice number using time + sequence
      const billNumber = await generateNextDocNumber(tx, 'sale', 'billNumber', 'INV');

      // Find or create customer by phone
      let customer = null;
      if (saleData.customerPhone) {
        customer = await tx.customer.findUnique({
          where: { phone: saleData.customerPhone }
        });

        if (!customer) {
          // Create new customer
          customer = await tx.customer.create({
            data: {
              name: saleData.customerName,
              phone: saleData.customerPhone,
              email: saleData.customerEmail || null,
              address: saleData.customerAddress || null,
              gstin: saleData.customerGSTIN || null,
              pan: saleData.customerPAN || null,
              createdBy: req.user.id
            }
          });
        }
      }

      // Calculate payment status
      const finalAmount = saleData.finalAmount;
      const balanceDue = finalAmount - amountPaid;
      let paymentStatus = 'unpaid';
      if (balanceDue <= 0) {
        paymentStatus = 'paid';
      } else if (amountPaid > 0) {
        paymentStatus = 'partial';
      }

      // Create sale with items
      const sale = await tx.sale.create({
        data: {
          ...saleData,
          billNumber,
          customerId: customer?.id || null,
          amountPaid,
          balanceDue: Math.max(0, balanceDue),
          paymentStatus,
          items: {
            create: items.map(item => ({
              productId: item.productId,
              productName: item.productName,
              quantity: item.quantity,
              price: item.price,
              total: item.total,
              hsnCode: item.hsnCode,
              batchNo: item.batchNo,
              expDate: item.expDate,
              mfgDate: item.mfgDate,
              unit: item.unit
            }))
          }
        },
        include: {
          items: { include: { product: true } },
          salesman: { select: { id: true, name: true } },
          branch: true,
          customer: true
        }
      });

      // Update customer ledger if customer exists
      if (customer) {
        // Add sale amount to customer balance (they owe us)
        const newBalance = customer.currentBalance + finalAmount - amountPaid;

        // Create transaction for sale
        await tx.customerTransaction.create({
          data: {
            customerId: customer.id,
            saleId: sale.id,
            type: 'sale',
            amount: finalAmount,
            balanceAfter: customer.currentBalance + finalAmount,
            description: `Invoice ${billNumber}`
          }
        });

        // If payment was made, create payment transaction
        if (amountPaid > 0) {
          const payment = await tx.payment.create({
            data: {
              customerId: customer.id,
              saleId: sale.id,
              amount: amountPaid,
              paymentMethod: saleData.paymentMethod,
              receivedBy: req.user.id
            }
          });

          await tx.customerTransaction.create({
            data: {
              customerId: customer.id,
              saleId: sale.id,
              paymentId: payment.id,
              type: 'payment',
              amount: amountPaid,
              balanceAfter: newBalance,
              description: `Payment for Invoice ${billNumber}`
            }
          });
        }

        // Update customer balance and totals
        await tx.customer.update({
          where: { id: customer.id },
          data: {
            currentBalance: newBalance,
            totalPurchases: { increment: finalAmount },
            totalPaid: { increment: amountPaid }
          }
        });
      }

      // Reduce salesman stock for each item
      for (const item of items) {
        const salesmanStock = await tx.salesmanStock.findUnique({
          where: { salesmanId_productId: { salesmanId: saleData.salesmanId, productId: item.productId } }
        });

        if (salesmanStock) {
          if (salesmanStock.quantity <= item.quantity) {
            await tx.salesmanStock.delete({
              where: { salesmanId_productId: { salesmanId: saleData.salesmanId, productId: item.productId } }
            });
          } else {
            await tx.salesmanStock.update({
              where: { salesmanId_productId: { salesmanId: saleData.salesmanId, productId: item.productId } },
              data: { quantity: salesmanStock.quantity - item.quantity }
            });
          }
        }
      }

      return sale;
    });

    createAuditLog(req.user.id, 'CREATE', 'Sale', result.id, null, { billNumber: result.billNumber, amount: result.finalAmount, customer: result.customerName }, req.ip);

    res.status(201).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get sale by ID
// Product-wise sales totals (quantity + revenue) for a given month or year —
// lets a salesman see which of their own products move, and an admin/manager
// see it across everyone, scoped the same way GET /api/sales is. Deliberately
// not gated behind the 'reports' permission (field staff don't have it) since
// this is meant to be visible to regular salesmen too, not just admins.
app.get('/api/reports/product-sales', authMiddleware, async (req, res) => {
  try {
    const { year, month, branchId, salesmanId } = req.query;
    const y = parseInt(year, 10) || new Date().getFullYear();
    let startDate, endDate;
    if (month) {
      const m = parseInt(month, 10) - 1;
      startDate = new Date(y, m, 1);
      endDate = new Date(y, m + 1, 1);
    } else {
      startDate = new Date(y, 0, 1);
      endDate = new Date(y + 1, 0, 1);
    }

    let saleWhere = await applyDataScope({}, req.user, { ownerField: 'salesmanId', branchField: 'branchId' });
    saleWhere.saleDate = { gte: startDate, lt: endDate };
    if (branchId && (!saleWhere.branchId || saleWhere.branchId === branchId)) saleWhere.branchId = branchId;
    if (salesmanId && (!saleWhere.salesmanId || saleWhere.salesmanId === salesmanId || saleWhere.salesmanId?.in?.includes(salesmanId))) {
      saleWhere.salesmanId = salesmanId;
    }

    const items = await prisma.saleItem.findMany({
      where: { sale: saleWhere },
      select: { productId: true, productName: true, unit: true, quantity: true, total: true },
    });

    const byProduct = new Map();
    for (const item of items) {
      const existing = byProduct.get(item.productId);
      if (existing) {
        existing.quantity += item.quantity;
        existing.revenue += item.total;
      } else {
        byProduct.set(item.productId, {
          productId: item.productId,
          productName: item.productName,
          unit: item.unit || null,
          quantity: item.quantity,
          revenue: item.total,
        });
      }
    }

    const products = Array.from(byProduct.values()).sort((a, b) => b.quantity - a.quantity);
    res.json({ year: y, month: month ? parseInt(month, 10) : null, products });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/sales/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const sale = await prisma.sale.findUnique({
      where: { id },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    if (!sale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    res.json(sale);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get pending sales for approval (Admin only)
app.get('/api/sales/pending/all', authMiddleware, requirePermission('sales', 'view'), async (req, res) => {
  try {
    const sales = await prisma.sale.findMany({
      where: { status: 'pending' },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true, email: true } },
        branch: true
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(sales);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve sale (Admin only)
app.put('/api/sales/:id/approve', authMiddleware, requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;

    const sale = await prisma.sale.update({
      where: { id },
      data: {
        status: 'approved',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    createAuditLog(req.user.id, 'APPROVE', 'Sale', id, null, { billNumber: sale.billNumber, amount: sale.finalAmount }, req.ip);

    res.json(sale);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reject sale (Admin only)
app.put('/api/sales/:id/reject', authMiddleware, requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;

    const sale = await prisma.sale.update({
      where: { id },
      data: {
        status: 'rejected',
        rejectionReason: rejectionReason || 'No reason provided',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    createAuditLog(req.user.id, 'REJECT', 'Sale', id, null, { billNumber: sale.billNumber, reason: rejectionReason }, req.ip);

    res.json(sale);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update sale (Admin can edit pending bills)
app.put('/api/sales/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { items, ...saleData } = req.body;

    // Get existing sale
    const existingSale = await prisma.sale.findUnique({
      where: { id },
      include: { items: true }
    });

    if (!existingSale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    // Only allow editing pending sales (unless the user has sales edit permission)
    if (existingSale.status !== 'pending' && !req.user.roleRef?.permissions?.sales?.edit) {
      return res.status(403).json({ error: 'Cannot edit approved/rejected sales' });
    }

    const result = await prisma.$transaction(async (tx) => {
      // Only replace items when the request actually sent a new item list —
      // a partial update (e.g. editing just discount or eInvoiceNo) must not wipe them.
      if (items) {
        await tx.saleItem.deleteMany({
          where: { saleId: id }
        });
      }

      // Update sale with new items
      const sale = await tx.sale.update({
        where: { id },
        data: {
          ...saleData,
          items: items ? {
            create: items.map(item => ({
              productId: item.productId,
              productName: item.productName,
              quantity: item.quantity,
              price: item.price,
              total: item.total,
              hsnCode: item.hsnCode,
              batchNo: item.batchNo,
              expDate: item.expDate,
              mfgDate: item.mfgDate,
              unit: item.unit
            }))
          } : undefined
        },
        include: {
          items: { include: { product: true } },
          salesman: { select: { id: true, name: true } },
          branch: true
        }
      });

      return sale;
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Soft-delete sale — bill row stays so the invoice number is never reused.
// Allowed for owner OR stock_manager/account_manager on ANY status, with a reason.
app.delete('/api/sales/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const reason = (req.body && req.body.reason ? String(req.body.reason) : '').trim();

    if (!reason) {
      return res.status(400).json({ error: 'A reason is required to delete a bill.' });
    }

    const existingSale = await prisma.sale.findUnique({
      where: { id },
      include: { items: true }
    });

    if (!existingSale) {
      return res.status(404).json({ error: 'Sale not found' });
    }
    if (existingSale.deletedAt) {
      return res.status(400).json({ error: 'Bill already deleted' });
    }

    if (!canAccessOwnOrPermitted(req.user, existingSale.salesmanId, 'sales', 'delete')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await prisma.$transaction(async (tx) => {
      // Reverse stock/customer effects only if the sale was APPROVED (otherwise
      // stock was never deducted and customer balance was never updated).
      if (existingSale.status === 'approved') {
        for (const item of existingSale.items) {
          await tx.salesmanStock.upsert({
            where: {
              salesmanId_productId: {
                salesmanId: existingSale.salesmanId,
                productId: item.productId
              }
            },
            update: { quantity: { increment: item.quantity } },
            create: {
              salesmanId: existingSale.salesmanId,
              branchId: existingSale.branchId,
              productId: item.productId,
              quantity: item.quantity
            }
          });
        }

        if (existingSale.customerId) {
          await tx.customer.update({
            where: { id: existingSale.customerId },
            data: {
              currentBalance: { decrement: (existingSale.finalAmount - (existingSale.amountPaid || 0)) },
              totalPurchases: { decrement: existingSale.finalAmount },
              totalPaid: { decrement: (existingSale.amountPaid || 0) }
            }
          });
        }

        await tx.customerTransaction.deleteMany({ where: { saleId: existingSale.id } });
        await tx.payment.deleteMany({ where: { saleId: existingSale.id } });
      }

      // Mark the bill as deleted but KEEP the row (invoice numbers are never reused)
      await tx.sale.update({
        where: { id: existingSale.id },
        data: {
          deletedAt: new Date(),
          deletedBy: req.user.id,
          deleteReason: reason
        }
      });
    });

    createAuditLog(req.user.id, 'DELETE', 'Sale', existingSale.id, null, { billNumber: existingSale.billNumber, reason }, req.ip);
    res.json({ message: 'Sale deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== CUSTOMER ROUTES ====================

// Get all customers
app.get('/api/customers', authMiddleware, async (req, res) => {
  try {
    const { q, limit } = req.query;
    const where = {};
    if (q && String(q).trim().length > 0) {
      const term = String(q).trim();
      where.OR = [
        { name: { contains: term } },
        { gstin: { contains: term } },
        { phone: { contains: term } },
      ];
    }
    // Field staff (salesmen) only see customers they've created themselves —
    // an admin/branch manager still sees everyone, since they legitimately
    // manage the whole customer base.
    const scope = req.user.roleRef?.dataScope ?? LEGACY_DATA_SCOPE_BY_ROLE[req.user.role] ?? 'own_records';
    if (scope === 'own_records') {
      where.createdBy = req.user.id;
    } else if (scope === 'own_team') {
      where.createdBy = { in: await getTeamUserIds(req.user.id) };
    }
    const customers = await prisma.customer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit ? Math.min(parseInt(String(limit), 10) || 20, 50) : undefined,
    });
    res.json(customers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get customer by ID with transactions
app.get('/api/customers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        sales: {
          orderBy: { createdAt: 'desc' },
          take: 20
        },
        transactions: {
          orderBy: { transactionDate: 'desc' },
          take: 50
        }
      }
    });

    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    res.json(customer);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get customer by phone
app.get('/api/customers/phone/:phone', authMiddleware, async (req, res) => {
  try {
    const { phone } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { phone }
    });
    res.json(customer);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create customer
app.post('/api/customers', authMiddleware, async (req, res) => {
  try {
    const customer = await prisma.customer.create({
      data: { ...req.body, createdBy: req.user.id }
    });

    createAuditLog(req.user.id, 'CREATE', 'Customer', customer.id, null, { name: customer.name, phone: customer.phone }, req.ip);

    res.status(201).json(customer);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update customer
app.put('/api/customers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.update({
      where: { id },
      data: req.body
    });
    res.json(customer);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get customer ledger (transactions)
app.get('/api/customers/:id/ledger', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { startDate, endDate } = req.query;

    const where = { customerId: id };
    if (startDate && endDate) {
      where.transactionDate = {
        gte: new Date(startDate),
        lte: new Date(endDate)
      };
    }

    const transactions = await prisma.customerTransaction.findMany({
      where,
      include: {
        sale: { select: { billNumber: true, amountPaid: true, balanceDue: true, finalAmount: true } },
        payment: { select: { paymentMethod: true, referenceNo: true } }
      },
      orderBy: { transactionDate: 'desc' }
    });

    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get customers with outstanding balance
app.get('/api/customers/outstanding/all', authMiddleware, async (req, res) => {
  try {
    const customers = await prisma.customer.findMany({
      where: {
        currentBalance: { gt: 0 }
      },
      orderBy: { currentBalance: 'desc' }
    });
    res.json(customers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get customers with advance balance (negative = we owe them)
app.get('/api/customers/advance/all', authMiddleware, async (req, res) => {
  try {
    const customers = await prisma.customer.findMany({
      where: {
        currentBalance: { lt: 0 }
      },
      orderBy: { currentBalance: 'asc' }
    });
    res.json(customers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== PAYMENT ROUTES ====================

// Get all payments — shared by both the Payment Received and Customer Ledger
// pages, so either permission grants access.
app.get('/api/payments', authMiddleware, async (req, res) => {
  try {
    const perms = req.user.roleRef?.permissions;
    if (!perms?.paymentReceived?.view && !perms?.customerLedger?.view) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const { customerId, startDate, endDate } = req.query;
    const where = {};
    if (customerId) where.customerId = customerId;
    if (startDate && endDate) {
      where.paymentDate = {
        gte: new Date(startDate),
        lte: new Date(endDate)
      };
    }

    const payments = await prisma.payment.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        sale: { select: { id: true, billNumber: true } }
      },
      orderBy: { paymentDate: 'desc' }
    });
    res.json(payments);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Record payment — shared by both the Payment Received and Customer Ledger
// pages, so either permission grants access.
app.post('/api/payments', authMiddleware, async (req, res) => {
  try {
    const perms = req.user.roleRef?.permissions;
    if (!perms?.paymentReceived?.create && !perms?.customerLedger?.create) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const { customerId, saleId, amount, paymentMethod, referenceNo, notes, isAdvance } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      // Get customer
      const customer = await tx.customer.findUnique({
        where: { id: customerId }
      });

      if (!customer) {
        throw new Error('Customer not found');
      }

      // Calculate new balance
      const newBalance = customer.currentBalance - amount;

      // Create payment
      const payment = await tx.payment.create({
        data: {
          customerId,
          saleId: saleId || null,
          amount,
          paymentMethod,
          referenceNo,
          notes,
          receivedBy: req.user.id
        }
      });

      // Create transaction record
      await tx.customerTransaction.create({
        data: {
          customerId,
          saleId: saleId || null,
          paymentId: payment.id,
          type: isAdvance ? 'advance' : 'payment',
          amount: amount,
          balanceAfter: newBalance,
          description: isAdvance
            ? `Advance payment received - ${paymentMethod}`
            : `Payment received - ${paymentMethod}${referenceNo ? ` (Ref: ${referenceNo})` : ''}`
        }
      });

      // Update customer balance
      await tx.customer.update({
        where: { id: customerId },
        data: {
          currentBalance: newBalance,
          totalPaid: { increment: amount }
        }
      });

      // If payment is for a specific sale, update sale payment status
      if (saleId) {
        const sale = await tx.sale.findUnique({ where: { id: saleId } });
        if (sale) {
          const newAmountPaid = sale.amountPaid + amount;
          const newBalanceDue = sale.finalAmount - newAmountPaid;
          let paymentStatus = 'unpaid';
          if (newBalanceDue <= 0) {
            paymentStatus = 'paid';
          } else if (newAmountPaid > 0) {
            paymentStatus = 'partial';
          }

          await tx.sale.update({
            where: { id: saleId },
            data: {
              amountPaid: newAmountPaid,
              balanceDue: Math.max(0, newBalanceDue),
              paymentStatus
            }
          });
        }
      }

      return payment;
    });

    // Fetch complete payment with relations
    const completePayment = await prisma.payment.findUnique({
      where: { id: result.id },
      include: {
        customer: { select: { id: true, name: true, phone: true, currentBalance: true } },
        sale: { select: { id: true, billNumber: true } }
      }
    });

    createAuditLog(req.user.id, 'CREATE', 'Payment', result.id, null, { customerId, amount, paymentMethod }, req.ip);

    res.status(201).json(completePayment);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update payment (Admin only)
app.put('/api/payments/:id', authMiddleware, requirePermission('customerLedger', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, paymentMethod, referenceNo, notes, paymentDate } = req.body;

    const existing = await prisma.payment.findUnique({
      where: { id },
      include: { sale: true }
    });
    if (!existing) {
      return res.status(404).json({ error: 'Payment not found' });
    }

    const parsedAmount = amount === undefined ? existing.amount : Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
      return res.status(400).json({ error: 'Invalid payment amount' });
    }
    const nextAmount = parsedAmount;
    const nextMethod = paymentMethod || existing.paymentMethod;

    const result = await prisma.$transaction(async (tx) => {
      const customer = await tx.customer.findUnique({ where: { id: existing.customerId } });
      if (!customer) throw new Error('Customer not found');

      const updated = await tx.payment.update({
        where: { id },
        data: {
          amount: nextAmount,
          paymentMethod: nextMethod,
          referenceNo: referenceNo === undefined ? existing.referenceNo : referenceNo,
          notes: notes === undefined ? existing.notes : notes,
          paymentDate: paymentDate ? new Date(paymentDate) : existing.paymentDate
        }
      });

      // Revert old payment effect and apply new one
      const currentBalanceAfter = customer.currentBalance + existing.amount - nextAmount;
      const totalPaidAfter = (customer.totalPaid || 0) - existing.amount + nextAmount;

      await tx.customer.update({
        where: { id: existing.customerId },
        data: {
          currentBalance: currentBalanceAfter,
          totalPaid: Math.max(0, totalPaidAfter)
        }
      });

      if (existing.saleId) {
        const sale = await tx.sale.findUnique({ where: { id: existing.saleId } });
        if (sale) {
          const newAmountPaid = Math.max(0, (sale.amountPaid || 0) - existing.amount + nextAmount);
          const newBalanceDue = Math.max(0, sale.finalAmount - newAmountPaid);
          let paymentStatus = 'unpaid';
          if (newBalanceDue <= 0) paymentStatus = 'paid';
          else if (newAmountPaid > 0) paymentStatus = 'partial';

          await tx.sale.update({
            where: { id: existing.saleId },
            data: {
              amountPaid: newAmountPaid,
              balanceDue: newBalanceDue,
              paymentStatus
            }
          });
        }
      }

      const txn = await tx.customerTransaction.findFirst({
        where: { paymentId: id }
      });
      const txnDescription = `Payment updated - ${nextMethod}${referenceNo ? ` (Ref: ${referenceNo})` : ''}`;
      if (txn) {
        await tx.customerTransaction.update({
          where: { id: txn.id },
          data: {
            amount: nextAmount,
            balanceAfter: currentBalanceAfter,
            description: txnDescription,
            transactionDate: paymentDate ? new Date(paymentDate) : txn.transactionDate
          }
        });
      } else {
        await tx.customerTransaction.create({
          data: {
            customerId: existing.customerId,
            saleId: existing.saleId || null,
            paymentId: id,
            type: 'payment',
            amount: nextAmount,
            balanceAfter: currentBalanceAfter,
            description: txnDescription,
            transactionDate: paymentDate ? new Date(paymentDate) : new Date()
          }
        });
      }

      return updated;
    });

    const complete = await prisma.payment.findUnique({
      where: { id: result.id },
      include: {
        customer: { select: { id: true, name: true, phone: true, currentBalance: true } },
        sale: { select: { id: true, billNumber: true } }
      }
    });

    createAuditLog(req.user.id, 'UPDATE', 'Payment', id, null, { amount: nextAmount, paymentMethod: nextMethod }, req.ip);
    res.json(complete);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get payment summary/dashboard stats
app.get('/api/payments/summary', authMiddleware, async (req, res) => {
  try {
    // Total outstanding (customers who owe us)
    const outstandingResult = await prisma.customer.aggregate({
      _sum: { currentBalance: true },
      where: { currentBalance: { gt: 0 } }
    });

    // Total advance (we owe customers)
    const advanceResult = await prisma.customer.aggregate({
      _sum: { currentBalance: true },
      where: { currentBalance: { lt: 0 } }
    });

    // Customers with outstanding
    const customersWithOutstanding = await prisma.customer.count({
      where: { currentBalance: { gt: 0 } }
    });

    // Customers with advance
    const customersWithAdvance = await prisma.customer.count({
      where: { currentBalance: { lt: 0 } }
    });

    // Today's collections
    const nowPay = new Date();
    const todayPayStr = `${nowPay.getFullYear()}-${String(nowPay.getMonth() + 1).padStart(2, '0')}-${String(nowPay.getDate()).padStart(2, '0')}`;
    const todayPay = new Date(todayPayStr + 'T00:00:00.000Z');
    const todayPayments = await prisma.payment.aggregate({
      _sum: { amount: true },
      where: {
        paymentDate: { gte: todayPay }
      }
    });

    res.json({
      totalOutstanding: outstandingResult._sum.currentBalance || 0,
      totalAdvance: Math.abs(advanceResult._sum.currentBalance || 0),
      customersWithOutstanding,
      customersWithAdvance,
      todayCollections: todayPayments._sum.amount || 0
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Threshold below which a salesman's held stock for a product is "running low".
const SALESMAN_LOW_STOCK_THRESHOLD = 10;

// One aggregated call for the salesman's own rich dashboard — target
// progress, today's sales, collections due, stock on hand, this month's
// sales trend, today's visits (from the existing check-in system — there's
// no separate "planned route" feature, so this reflects actual check-ins,
// not a pre-planned stop list), recent orders, payments to collect, current
// stock levels, and a month-to-date summary. Always scoped to the caller —
// this is a personal dashboard, not a report.
app.get('/api/dashboard/salesman-summary', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const daysInMonth = Math.round((startOfNextMonth - startOfMonth) / (1000 * 60 * 60 * 24));
    const dayOfMonth = now.getDate();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const todayStart = new Date(todayStr + 'T00:00:00.000Z');
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setUTCDate(tomorrowStart.getUTCDate() + 1);

    const monthSales = await prisma.sale.findMany({
      where: { salesmanId: userId, saleDate: { gte: startOfMonth } },
      include: { items: true },
      orderBy: { saleDate: 'asc' }
    });

    const monthTotal = monthSales.reduce((s, x) => s + x.finalAmount, 0);
    const todaySales = monthSales.filter(s => new Date(s.saleDate) >= todayStart && new Date(s.saleDate) < tomorrowStart);
    const todayTotal = todaySales.reduce((s, x) => s + x.finalAmount, 0);
    const dailyAvgSoFar = dayOfMonth > 1 ? (monthTotal - todayTotal) / (dayOfMonth - 1) : null;
    const vsDailyAvgPct = dailyAvgSoFar ? Math.round(((todayTotal - dailyAvgSoFar) / dailyAvgSoFar) * 100) : null;

    // Weekly buckets (week 1 = days 1-7, week 2 = 8-14, ...), up to 5 weeks.
    const weekBuckets = [0, 0, 0, 0, 0];
    for (const s of monthSales) {
      const d = new Date(s.saleDate).getDate();
      weekBuckets[Math.min(4, Math.floor((d - 1) / 7))] += s.finalAmount;
    }
    const totalWeeksInMonth = Math.ceil(daysInMonth / 7);
    const salesChartWeeks = weekBuckets.slice(0, totalWeeksInMonth).map((amount, i) => ({ label: `Week ${i + 1}`, amount }));

    // Best seller this month, by quantity.
    const qtyByProduct = new Map();
    for (const s of monthSales) {
      for (const item of s.items) {
        qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) || 0) + item.quantity);
      }
    }
    let bestProductId = null, bestQty = 0;
    for (const [pid, qty] of qtyByProduct.entries()) {
      if (qty > bestQty) { bestQty = qty; bestProductId = pid; }
    }
    const bestSeller = bestProductId ? (await prisma.product.findUnique({ where: { id: bestProductId } }))?.name || null : null;

    const target = req.user.monthlyTarget || null;
    const weeksLeft = Math.max(1, totalWeeksInMonth - Math.floor((dayOfMonth - 1) / 7));
    const neededPerWeek = target ? Math.round(Math.max(0, target - monthTotal) / weeksLeft) : null;

    const myStock = await prisma.salesmanStock.findMany({ where: { salesmanId: userId }, include: { product: true } });
    const stockValue = myStock.reduce((s, x) => s + x.quantity * (x.product?.price || 0), 0);
    const stockUnits = myStock.reduce((s, x) => s + x.quantity, 0);
    const lowStockCount = myStock.filter(x => x.quantity < SALESMAN_LOW_STOCK_THRESHOLD).length;

    const soldThisMonthByProduct = new Map();
    for (const s of monthSales) {
      for (const item of s.items) {
        soldThisMonthByProduct.set(item.productId, (soldThisMonthByProduct.get(item.productId) || 0) + item.quantity);
      }
    }
    const currentStock = myStock.map(x => ({
      productId: x.productId,
      productName: x.product?.name || 'Unknown',
      unit: x.product?.unit || '',
      inHand: x.quantity,
      soldThisMonth: soldThisMonthByProduct.get(x.productId) || 0,
      level: x.quantity < SALESMAN_LOW_STOCK_THRESHOLD ? 'low' : 'good',
    }));

    // Collections due — customers this salesman created, still owing money.
    const myCustomers = await prisma.customer.findMany({ where: { createdBy: userId, currentBalance: { gt: 0 } } });
    const collectionsTotal = myCustomers.reduce((s, c) => s + c.currentBalance, 0);
    const paymentsToCollect = [];
    for (const c of myCustomers) {
      const oldestUnpaidSale = await prisma.sale.findFirst({
        where: { customerId: c.id, balanceDue: { gt: 0 } },
        orderBy: { saleDate: 'asc' },
      });
      const refDate = oldestUnpaidSale?.dueDate || oldestUnpaidSale?.saleDate || c.updatedAt;
      const daysOverdue = Math.floor((now - new Date(refDate)) / (1000 * 60 * 60 * 24));
      paymentsToCollect.push({ customerId: c.id, name: c.name, amount: c.currentBalance, daysOverdue });
    }
    paymentsToCollect.sort((a, b) => b.daysOverdue - a.daysOverdue);
    const overdue30Plus = paymentsToCollect.filter(p => p.daysOverdue >= 30).reduce((s, p) => s + p.amount, 0);

    // Today's visits — reflects actual check-ins (there's no separate
    // "planned route" feature yet to show upcoming/pending stops). visitDate
    // is the date-only, indexed field used for this everywhere else in the
    // app (see /api/gps/live-tracking) — checkInTime is a precise timestamp.
    const todaysVisits = await prisma.customerVisit.findMany({
      where: { userId, visitDate: { gte: todayStart, lt: tomorrowStart } },
      include: { customer: { select: { id: true, name: true, address: true } } },
      orderBy: { checkInTime: 'asc' },
    });

    const recentOrders = await prisma.order.findMany({
      where: { salesmanId: userId },
      include: { items: true },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    const [attendanceRecords, dealerVisitsCount, expenditures, dealerApps] = await Promise.all([
      prisma.attendance.findMany({ where: { userId, date: { gte: startOfMonth } } }),
      prisma.customerVisit.count({ where: { userId, visitDate: { gte: startOfMonth } } }),
      prisma.expenditure.findMany({ where: { userId, date: { gte: startOfMonth } } }),
      prisma.dealerApplication.findMany({ where: { userId, createdAt: { gte: startOfMonth } } }),
    ]);

    res.json({
      target,
      monthAchieved: monthTotal,
      daysLeftInMonth: Math.max(0, daysInMonth - dayOfMonth),
      todaySales: { amount: todayTotal, orderCount: todaySales.length, vsDailyAvgPct },
      collectionsDue: { total: collectionsTotal, overdue30Plus, customerCount: myCustomers.length },
      stockWithMe: { value: stockValue, lowStockCount, totalUnits: stockUnits, productCount: myStock.length },
      salesChart: {
        weeks: salesChartWeeks,
        neededPerWeek,
        ordersCount: monthSales.length,
        avgOrder: monthSales.length ? Math.round(monthTotal / monthSales.length) : 0,
        bestSeller,
      },
      todaysVisits: todaysVisits.map(v => ({
        id: v.id,
        customerName: v.customer?.name || v.customerName || 'Unknown',
        location: v.customer?.address || v.checkInAddress || null,
        checkInTime: v.checkInTime,
        checkOutTime: v.checkOutTime,
        outcome: v.outcome,
        orderId: v.orderId,
        amountCollected: v.amountCollected,
        inProgress: !v.checkOutTime,
      })),
      recentOrders: recentOrders.map(o => ({
        id: o.id,
        orderNumber: o.orderNumber,
        customerName: o.customerName,
        itemCount: o.items.length,
        amount: o.finalAmount,
        status: o.orderStatus,
      })),
      paymentsToCollect: paymentsToCollect.slice(0, 5),
      currentStock,
      monthSummary: {
        attendanceDaysPresent: attendanceRecords.filter(a => ['present', 'half_day', 'late'].includes(a.status)).length,
        attendanceDaysTotal: attendanceRecords.length,
        dealerVisits: dealerVisitsCount,
        avgVisitsPerDay: dayOfMonth > 0 ? Math.round((dealerVisitsCount / dayOfMonth) * 10) / 10 : 0,
        expensesTotal: expenditures.reduce((s, e) => s + e.amount, 0),
        expensesPendingAmount: expenditures.filter(e => e.status === 'pending').reduce((s, e) => s + e.amount, 0),
        newDealers: dealerApps.length,
        newDealersPending: dealerApps.filter(a => a.status === 'pending').length,
      },
    });
  } catch (error) {
    console.error('GET /api/dashboard/salesman-summary failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// One aggregated call for the admin's rich, "bill book" style dashboard —
// collections/payables, a computed net cash position (there's no real
// bank/cash ledger in the app, so this is clearly an estimate: payments
// received minus supplier payments minus approved expenses, not a
// bank-reconciled balance), this month's and FY-to-date sales, a monthly
// sales trend, top salesmen, today's attendance, latest invoices, out-of-
// stock products, and top customers by outstanding balance. Restricted to
// dataScope 'all' — this is company-wide financial data.
app.get('/api/dashboard/admin-summary', authMiddleware, async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope !== 'all') {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const todayStart = new Date(todayStr + 'T00:00:00.000Z');
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setUTCDate(tomorrowStart.getUTCDate() + 1);
    // Indian financial year: Apr 1 - Mar 31.
    const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const fyStart = new Date(fyStartYear, 3, 1);
    const fyLabel = `FY ${fyStartYear}-${String((fyStartYear + 1) % 100).padStart(2, '0')}`;

    // ---- To collect / To pay / net cash position ----
    const [outstandingAgg, advanceAgg, customersOwingCount, unpaidPurchases, allPayments, allSupplierPayments, allExpenses, todayPayments] = await Promise.all([
      prisma.customer.aggregate({ _sum: { currentBalance: true }, where: { currentBalance: { gt: 0 } } }),
      prisma.customer.aggregate({ _sum: { currentBalance: true }, where: { currentBalance: { lt: 0 } } }),
      prisma.customer.count({ where: { currentBalance: { gt: 0 } } }),
      prisma.purchase.findMany({ where: { balanceDue: { gt: 0 } } }),
      prisma.payment.aggregate({ _sum: { amount: true } }),
      prisma.supplierPayment.aggregate({ _sum: { amount: true } }),
      prisma.expenditure.aggregate({ _sum: { amount: true }, where: { status: { not: 'rejected' } } }),
      prisma.payment.aggregate({ _sum: { amount: true }, where: { paymentDate: { gte: todayStart } } }),
    ]);
    const toCollect = outstandingAgg._sum.currentBalance || 0;
    const advanceHeld = Math.abs(advanceAgg._sum.currentBalance || 0);
    const toPay = unpaidPurchases.reduce((s, p) => s + p.balanceDue, 0);
    const netCashPosition = (allPayments._sum.amount || 0) - (allSupplierPayments._sum.amount || 0) - (allExpenses._sum.amount || 0);

    // ---- This month's sales / purchases / expenses, FY to date ----
    const [monthSales, monthPurchases, monthExpenses, fySalesAgg] = await Promise.all([
      prisma.sale.findMany({ where: { saleDate: { gte: startOfMonth } }, include: { salesman: { select: { id: true, name: true } } }, orderBy: { saleDate: 'desc' } }),
      prisma.purchase.aggregate({ _sum: { finalAmount: true }, where: { purchaseDate: { gte: startOfMonth } } }),
      prisma.expenditure.aggregate({ _sum: { amount: true }, where: { date: { gte: startOfMonth }, status: { not: 'rejected' } } }),
      prisma.sale.aggregate({ _sum: { finalAmount: true }, where: { saleDate: { gte: fyStart } } }),
    ]);
    const monthSalesTotal = monthSales.reduce((s, x) => s + x.finalAmount, 0);

    // ---- Sales by month (last 6 months) ----
    const monthlyChart = [];
    for (let i = 5; i >= 0; i--) {
      const mStart = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const mEnd = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      const agg = await prisma.sale.aggregate({ _sum: { finalAmount: true }, where: { saleDate: { gte: mStart, lt: mEnd } } });
      monthlyChart.push({ label: monthShortLabel(mStart), amount: agg._sum.finalAmount || 0 });
    }
    function monthShortLabel(d) {
      return d.toLocaleString('en-US', { month: 'short' });
    }

    // ---- Last invoice overall (for the "no sales since..." banner) ----
    const lastSale = await prisma.sale.findFirst({ orderBy: { saleDate: 'desc' } });
    const daysSinceLastSale = lastSale ? Math.floor((now - new Date(lastSale.saleDate)) / (1000 * 60 * 60 * 24)) : null;

    // ---- Top salesmen by their latest 5 invoices ----
    const fieldStaffWhere = await whereFieldStaff();
    const salesmen = await prisma.user.findMany({ where: { ...fieldStaffWhere, isActive: true }, select: { id: true, name: true } });
    const salesmenWithTotals = await Promise.all(salesmen.map(async (sm) => {
      const latest5 = await prisma.sale.findMany({ where: { salesmanId: sm.id }, orderBy: { saleDate: 'desc' }, take: 5 });
      return { id: sm.id, name: sm.name, latest5Total: latest5.reduce((s, x) => s + x.finalAmount, 0) };
    }));
    salesmenWithTotals.sort((a, b) => b.latest5Total - a.latest5Total);
    const topSalesmen = salesmenWithTotals.slice(0, 5);
    const maxSalesmanTotal = Math.max(1, ...topSalesmen.map(s => s.latest5Total));

    // ---- Attendance today / expenses to approve / company-wide "to approve" ----
    const [totalActiveEmployees, presentToday, expensesToApproveCount, onRouteCount, pendingLeavesCount, pendingOrdersCount, pendingDealerAppsCount] = await Promise.all([
      prisma.user.count({ where: { isActive: true } }),
      prisma.attendance.count({ where: { date: { gte: todayStart }, status: { in: ['present', 'half_day', 'late'] } } }),
      prisma.expenditure.count({ where: { status: 'pending' } }),
      prisma.customerVisit.count({ where: { visitDate: { gte: todayStart, lt: tomorrowStart }, checkOutTime: null } }),
      prisma.leaveRequest.count({ where: { status: 'pending' } }),
      prisma.order.count({ where: { orderStatus: 'pending' } }),
      prisma.dealerApplication.count({ where: { status: 'pending' } }),
    ]);
    const toApproveCount = expensesToApproveCount + pendingLeavesCount + pendingOrdersCount + pendingDealerAppsCount;

    // ---- Latest sale invoices ----
    const latestInvoices = monthSales.slice(0, 5).length === 5
      ? monthSales.slice(0, 5)
      : await prisma.sale.findMany({ orderBy: { saleDate: 'desc' }, take: 5, include: { salesman: { select: { id: true, name: true } } } });

    // ---- Out of stock ----
    const companyStockAll = await prisma.companyStock.findMany({ include: { product: true } });
    const outOfStock = companyStockAll.filter(cs => cs.quantity <= 0);
    const totalWarehouseUnits = companyStockAll.reduce((s, cs) => s + cs.quantity, 0);

    // ---- Who owes you the most ----
    const topDebtors = await prisma.customer.findMany({
      where: { currentBalance: { gt: 0 } },
      orderBy: { currentBalance: 'desc' },
      take: 4,
    });
    const topDebtorsWithLastBill = await Promise.all(topDebtors.map(async (c) => {
      const lastBill = await prisma.sale.findFirst({ where: { customerId: c.id }, orderBy: { saleDate: 'desc' } });
      const daysSince = lastBill ? Math.floor((now - new Date(lastBill.saleDate)) / (1000 * 60 * 60 * 24)) : null;
      return { id: c.id, name: c.name, phone: c.phone, due: c.currentBalance, lastBillDate: lastBill?.saleDate || null, daysSince };
    }));

    res.json({
      fyLabel,
      summary: {
        toCollect, customersOwingCount, advanceHeld,
        toPay, unpaidPurchaseCount: unpaidPurchases.length,
        netCashPosition,
        todayCollection: todayPayments._sum.amount || 0,
      },
      monthLabel: now.toLocaleString('en-US', { month: 'long' }),
      monthSalesTotal,
      monthPurchasesTotal: monthPurchases._sum.finalAmount || 0,
      monthExpensesTotal: monthExpenses._sum.amount || 0,
      fySalesTotal: fySalesAgg._sum.finalAmount || 0,
      fyStartDate: fyStart,
      monthlyChart,
      lastSale: lastSale ? { customerName: lastSale.customerName, amount: lastSale.finalAmount, daysSince: daysSinceLastSale } : null,
      topSalesmen: topSalesmen.map(s => ({ ...s, sharePct: Math.round((s.latest5Total / maxSalesmanTotal) * 100) })),
      attendance: { present: presentToday, total: totalActiveEmployees },
      expensesToApproveCount,
      teamToday: { present: presentToday, total: totalActiveEmployees, onRoute: onRouteCount, toApprove: toApproveCount },
      latestInvoices: latestInvoices.map(s => ({
        id: s.id, customerName: s.customerName, salesmanName: s.salesman?.name || '-',
        saleDate: s.saleDate, amount: s.finalAmount, paymentStatus: s.paymentStatus,
      })),
      outOfStock: {
        count: outOfStock.length,
        totalWarehouseUnits,
        productCount: companyStockAll.length,
        items: outOfStock.slice(0, 5).map(cs => ({ productId: cs.productId, name: cs.product?.name || 'Unknown', unit: cs.product?.unit || '' })),
      },
      topDebtors: topDebtorsWithLastBill,
    });
  } catch (error) {
    console.error('GET /api/dashboard/admin-summary failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Lets a manager set a monthly sales target for one of their own direct
// reports — a narrower, self-service alternative to the full users.edit
// permission just for this one field, matching the "Set Targets" action on
// the manager dashboard. Admins (dataScope 'all') can target anyone.
app.put('/api/users/:id/target', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { monthlyTarget } = req.body;

    const target = await prisma.user.findUnique({ where: { id }, select: { managerId: true } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }
    const isAdmin = req.user.roleRef?.dataScope === 'all';
    if (!isAdmin && target.managerId !== req.user.id) {
      return res.status(403).json({ error: "Can only set targets for your own team" });
    }

    const user = await prisma.user.update({
      where: { id },
      data: { monthlyTarget: monthlyTarget === '' || monthlyTarget === null ? null : parseFloat(monthlyTarget) },
    });
    res.json(sanitizeUser(user));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// One aggregated call for a manager's ("own_team" Data Scope) dashboard —
// team target progress, today's sales/attendance/visits, clients the team
// owes money to, a per-salesman performance table, this week's attendance
// grid, pending approvals waiting on the manager (leave/expense/order —
// summarized here, actioned via the existing per-module endpoints), upcoming
// leaves, clients that have gone quiet, and a month-to-date team summary.
// "Team" here means the manager's direct reports (User.managerId = me) —
// not the manager themself, matching the dashboard's per-salesman table.
app.get('/api/dashboard/manager-summary', authMiddleware, async (req, res) => {
  try {
    const managerId = req.user.id;
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const daysInMonth = Math.round((startOfNextMonth - startOfMonth) / (1000 * 60 * 60 * 24));
    const dayOfMonth = now.getDate();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const todayStart = new Date(todayStr + 'T00:00:00.000Z');
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setUTCDate(tomorrowStart.getUTCDate() + 1);
    // Start of this week (Monday).
    const weekDay = now.getDay(); // 0 = Sun
    const mondayOffset = weekDay === 0 ? -6 : 1 - weekDay;
    const startOfWeek = new Date(todayStart);
    startOfWeek.setUTCDate(startOfWeek.getUTCDate() + mondayOffset);

    const team = await prisma.user.findMany({ where: { managerId }, select: { id: true, name: true, monthlyTarget: true, isActive: true } });
    const teamIds = team.map(t => t.id);
    const teamSize = team.length;

    if (teamSize === 0) {
      return res.json({ teamSize: 0 });
    }

    const [todayAttendance, monthSalesAll, teamCustomers, weekAttendance, pendingLeaves, pendingExpenses, pendingOrders, monthPayments, monthExpenditures] = await Promise.all([
      prisma.attendance.findMany({ where: { userId: { in: teamIds }, date: { gte: todayStart, lt: tomorrowStart } } }),
      prisma.sale.findMany({ where: { salesmanId: { in: teamIds }, saleDate: { gte: startOfMonth } } }),
      prisma.customer.findMany({ where: { createdBy: { in: teamIds } } }),
      prisma.attendance.findMany({ where: { userId: { in: teamIds }, date: { gte: startOfWeek, lt: tomorrowStart } } }),
      prisma.leaveRequest.findMany({ where: { userId: { in: teamIds }, status: 'pending' }, include: { user: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
      prisma.expenditure.findMany({ where: { userId: { in: teamIds }, status: 'pending' }, include: { user: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
      prisma.order.findMany({ where: { salesmanId: { in: teamIds }, orderStatus: 'pending' }, include: { salesman: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
      prisma.payment.aggregate({ _sum: { amount: true }, where: { receivedBy: { in: teamIds }, paymentDate: { gte: startOfMonth } } }),
      prisma.expenditure.findMany({ where: { userId: { in: teamIds }, date: { gte: startOfMonth }, status: { not: 'rejected' } } }),
    ]);

    const todaySalesAll = monthSalesAll.filter(s => new Date(s.saleDate) >= todayStart);
    const todayVisits = await prisma.customerVisit.findMany({ where: { userId: { in: teamIds }, visitDate: { gte: todayStart, lt: tomorrowStart } } });
    const monthVisits = await prisma.customerVisit.count({ where: { userId: { in: teamIds }, visitDate: { gte: startOfMonth } } });

    const teamTarget = team.reduce((s, t) => s + (t.monthlyTarget || 0), 0);
    const teamMonthSales = monthSalesAll.reduce((s, x) => s + x.finalAmount, 0);
    const teamTodaySales = todaySalesAll.reduce((s, x) => s + x.finalAmount, 0);
    const weeksLeft = Math.max(1, Math.ceil((daysInMonth - dayOfMonth) / 7));
    const neededPerDay = teamTarget ? Math.round(Math.max(0, teamTarget - teamMonthSales) / Math.max(1, daysInMonth - dayOfMonth + 1)) : null;

    const presentIds = new Set(todayAttendance.filter(a => ['present', 'half_day', 'late'].includes(a.status)).map(a => a.userId));
    const leaveIds = new Set(todayAttendance.filter(a => a.status === 'on_leave').map(a => a.userId));
    const absentIds = new Set(todayAttendance.filter(a => a.status === 'absent').map(a => a.userId));
    const lateIds = new Set(todayAttendance.filter(a => a.status === 'late').map(a => a.userId));

    const customersByUser = new Map();
    for (const c of teamCustomers) {
      const arr = customersByUser.get(c.createdBy) || [];
      arr.push(c);
      customersByUser.set(c.createdBy, arr);
    }

    const salesByUser = new Map();
    for (const s of monthSalesAll) {
      salesByUser.set(s.salesmanId, (salesByUser.get(s.salesmanId) || 0) + s.finalAmount);
    }
    const visitsTodayByUser = new Map();
    for (const v of todayVisits) {
      visitsTodayByUser.set(v.userId, (visitsTodayByUser.get(v.userId) || 0) + 1);
    }

    const teamPerformance = team.map(t => {
      const att = todayAttendance.find(a => a.userId === t.id);
      const myCustomers = customersByUser.get(t.id) || [];
      const owed = myCustomers.reduce((s, c) => s + Math.max(0, c.currentBalance), 0);
      const monthSales = salesByUser.get(t.id) || 0;
      return {
        id: t.id,
        name: t.name,
        attendance: att ? { status: att.status, checkInTime: att.checkInTime } : { status: 'absent', checkInTime: null },
        visitsToday: visitsTodayByUser.get(t.id) || 0,
        monthSales,
        target: t.monthlyTarget || null,
        targetPct: t.monthlyTarget ? Math.min(100, Math.round((monthSales / t.monthlyTarget) * 100)) : null,
        clientsOwe: owed,
      };
    });

    // ---- Attendance this week grid ----
    const weekDays = [];
    for (let i = 0; i < 6; i++) {
      const d = new Date(startOfWeek);
      d.setUTCDate(d.getUTCDate() + i);
      weekDays.push(d);
    }
    const attendanceGrid = team.map(t => ({
      id: t.id,
      name: t.name,
      days: weekDays.map(d => {
        const rec = weekAttendance.find(a => a.userId === t.id && new Date(a.date).toDateString() === d.toDateString());
        return rec ? rec.status : null;
      }),
    }));

    // ---- Waiting for you (combined pending approvals) ----
    const waitingForYou = [
      ...pendingLeaves.map(l => ({
        type: 'leave', id: l.id, userName: l.user.name,
        label: `${l.leaveType.charAt(0).toUpperCase() + l.leaveType.slice(1)} leave · ${l.totalDays}d`,
        detail: `${shortDate(l.startDate)} - ${shortDate(l.endDate)}`, createdAt: l.createdAt,
      })),
      ...pendingExpenses.map(e => ({
        type: 'expense', id: e.id, userName: e.user.name,
        label: e.description, detail: `₹${e.amount.toLocaleString()}`, createdAt: e.createdAt,
      })),
      ...pendingOrders.map(o => ({
        type: 'order', id: o.id, userName: o.salesman?.name || '-',
        label: `Order ${o.orderNumber}`, detail: `${o.customerName} · ₹${o.finalAmount.toLocaleString()}`, createdAt: o.createdAt,
      })),
    ].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    function shortDate(d) { return new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }); }

    // ---- Upcoming/recent leaves (pending + approved, not too old) ----
    const recentLeaves = await prisma.leaveRequest.findMany({
      where: { userId: { in: teamIds }, status: { in: ['pending', 'approved'] } },
      include: { user: { select: { name: true } } },
      orderBy: { startDate: 'desc' },
      take: 6,
    });

    // ---- Clients going quiet (no visit or sale in 30+ days) ----
    const quietCutoff = new Date(now);
    quietCutoff.setDate(quietCutoff.getDate() - 30);
    const clientsGoingQuiet = [];
    for (const c of teamCustomers.filter(c => c.currentBalance >= 0)) {
      const [lastSale, lastVisit] = await Promise.all([
        prisma.sale.findFirst({ where: { customerId: c.id }, orderBy: { saleDate: 'desc' }, select: { saleDate: true } }),
        prisma.customerVisit.findFirst({ where: { customerId: c.id }, orderBy: { visitDate: 'desc' }, select: { visitDate: true } }),
      ]);
      const lastActivity = [lastSale?.saleDate, lastVisit?.visitDate].filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] || null;
      if (!lastActivity || new Date(lastActivity) < quietCutoff) {
        const owner = team.find(t => t.id === c.createdBy);
        clientsGoingQuiet.push({
          id: c.id, name: c.name, due: c.currentBalance,
          ownerName: owner?.name || '-',
          daysSinceActivity: lastActivity ? Math.floor((now - new Date(lastActivity)) / (1000 * 60 * 60 * 24)) : null,
        });
      }
    }
    clientsGoingQuiet.sort((a, b) => (b.daysSinceActivity || 999) - (a.daysSinceActivity || 999));

    const monthExpensesTotal = monthExpenditures.reduce((s, e) => s + e.amount, 0);
    const monthExpensesPending = monthExpenditures.filter(e => e.status === 'pending').reduce((s, e) => s + e.amount, 0);

    // "On the field" = checked into a visit right now and not yet checked out.
    const onFieldCount = new Set(todayVisits.filter(v => !v.checkOutTime).map(v => v.userId)).size;

    // Overdue 30+ days, across all customers the team owns.
    let clientsOweOverdue30Plus = 0;
    for (const c of teamCustomers.filter(c => c.currentBalance > 0)) {
      const oldestUnpaid = await prisma.sale.findFirst({
        where: { customerId: c.id, balanceDue: { gt: 0 } },
        orderBy: { saleDate: 'asc' },
      });
      const refDate = oldestUnpaid?.dueDate || oldestUnpaid?.saleDate;
      if (refDate && Math.floor((now - new Date(refDate)) / (1000 * 60 * 60 * 24)) >= 30) {
        clientsOweOverdue30Plus += c.currentBalance;
      }
    }

    res.json({
      teamSize,
      onField: onFieldCount,
      pendingApprovalsCount: waitingForYou.length,
      team: {
        target: teamTarget || null,
        achieved: teamMonthSales,
        pct: teamTarget ? Math.min(100, Math.round((teamMonthSales / teamTarget) * 100)) : null,
        neededPerDay,
        daysLeftInMonth: Math.max(0, daysInMonth - dayOfMonth),
      },
      todaySales: { amount: teamTodaySales, orderCount: todaySalesAll.length, visitsDone: todayVisits.length },
      attendanceToday: {
        present: presentIds.size, total: teamSize,
        onLeave: leaveIds.size, absent: absentIds.size, late: lateIds.size,
      },
      clientsOwe: {
        total: teamCustomers.reduce((s, c) => s + Math.max(0, c.currentBalance), 0),
        overdue30Plus: clientsOweOverdue30Plus,
      },
      activeClients: {
        total: teamCustomers.filter(c => c.isActive !== false).length,
        newThisMonth: teamCustomers.filter(c => new Date(c.createdAt) >= startOfMonth).length,
        inactive: teamCustomers.filter(c => c.isActive === false).length,
      },
      teamPerformance,
      attendanceGrid,
      weekDayLabels: weekDays.map(d => d.toLocaleDateString('en-IN', { weekday: 'short' }).toUpperCase()),
      waitingForYou: waitingForYou.slice(0, 6),
      recentLeaves: recentLeaves.map(l => ({
        id: l.id, userName: l.user.name, leaveType: l.leaveType, status: l.status,
        startDate: l.startDate, endDate: l.endDate, totalDays: l.totalDays,
      })),
      clientsGoingQuiet: clientsGoingQuiet.slice(0, 5),
      monthSummary: {
        attendanceRatePct: Math.round((weekAttendance.filter(a => ['present', 'half_day', 'late'].includes(a.status)).length / Math.max(1, weekAttendance.length)) * 100),
        dealerVisits: monthVisits,
        avgVisitsPerPersonPerDay: dayOfMonth > 0 && teamSize > 0 ? Math.round((monthVisits / teamSize / dayOfMonth) * 10) / 10 : 0,
        teamExpenses: monthExpensesTotal,
        teamExpensesPending: monthExpensesPending,
        collectionsThisMonth: monthPayments._sum.amount || 0,
      },
    });
  } catch (error) {
    console.error('GET /api/dashboard/manager-summary failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==================== ORDERS ROUTES (Purchase Invoice) ====================

// Get all orders
app.get('/api/orders', authMiddleware, async (req, res) => {
  try {
    const { salesmanId, branchId, orderStatus } = req.query;
    let where = {};
    // Self-service endpoint: someone without orders.view permission can only
    // ever see their own orders, regardless of what salesmanId they pass.
    if (!req.user.roleRef?.permissions?.orders?.view) {
      where.salesmanId = req.user.id;
    } else {
      // Scope to the viewer's Data Scope first (all / own_branch / own_team /
      // own_records), then let an explicit filter further narrow it — never
      // let a query param escape the caller's own scope.
      where = await applyDataScope(where, req.user, { ownerField: 'salesmanId', branchField: 'branchId' });
      if (salesmanId && (!where.salesmanId || where.salesmanId === salesmanId || where.salesmanId?.in?.includes(salesmanId))) {
        where.salesmanId = salesmanId;
      }
    }
    if (branchId && (!where.branchId || where.branchId === branchId)) where.branchId = branchId;
    if (orderStatus) where.orderStatus = orderStatus;

    const orders = await prisma.order.findMany({
      where,
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get order by ID
app.get('/api/orders/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (!canAccessOwnOrPermitted(req.user, order.salesmanId, 'orders', 'view')) {
      return res.status(403).json({ error: 'Cannot view another employee\'s order' });
    }

    res.json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get pending orders for approval (Admin + Branch Manager)
app.get('/api/orders/pending/all', authMiddleware, requirePermission('orders', 'view'), async (req, res) => {
  try {
    let where = { orderStatus: 'pending' };
    where = await applyDataScope(where, req.user, { branchField: 'branchId' });
    const orders = await prisma.order.findMany({
      where,
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true, email: true } },
        branch: true
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create order (Purchase Invoice)
app.post('/api/orders', authMiddleware, async (req, res) => {
  try {
    const { items, amountPaid = 0, ...orderData } = req.body;

    // branchId is a required FK. Users without their own branch (e.g. an admin
    // placing an order) may not even have permission to list branches, so resolve
    // a fallback here server-side rather than relying on the frontend to supply one.
    if (!orderData.branchId) {
      const fallbackBranch = await prisma.branch.findFirst({ orderBy: { createdAt: 'asc' } });
      if (!fallbackBranch) {
        return res.status(400).json({ error: 'No branch exists yet. Please create a branch before placing an order.' });
      }
      orderData.branchId = fallbackBranch.id;
    }

    // Generate serial-wise purchase invoice number using time + sequence
    const orderNumber = await generateNextDocNumber(prisma, 'order', 'orderNumber', 'PO');

    // Calculate payment status
    const finalAmount = orderData.finalAmount || 0;
    const balanceDue = Math.max(0, finalAmount - amountPaid);
    let paymentStatus = 'unpaid';
    if (balanceDue <= 0) {
      paymentStatus = 'paid';
    } else if (amountPaid > 0) {
      paymentStatus = 'partial';
    }

    // Create order with items
    const order = await prisma.order.create({
      data: {
        ...orderData,
        orderNumber,
        amountPaid,
        balanceDue,
        paymentStatus,
        items: {
          create: items.map(item => ({
            productId: item.productId,
            productName: item.productName,
            quantity: item.quantity,
            price: item.price,
            total: item.total,
            hsnCode: item.hsnCode,
            batchNo: item.batchNo,
            expDate: item.expDate,
            mfgDate: item.mfgDate,
            unit: item.unit,
            availability: item.availability || 'available'
          }))
        }
      },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    // Notify everyone who can confirm orders (anyone whose role grants
    // orders.edit) that a new order is waiting — excluding the submitter
    // themself, even if their own role happens to also carry that permission.
    const approvers = await prisma.user.findMany({ where: { roleId: { not: null } }, include: { roleRef: true } });
    const notifyIds = approvers
      .filter(u => u.id !== req.user.id && u.roleRef?.permissions?.orders?.edit)
      .map(u => u.id);
    for (const userId of notifyIds) {
      await prisma.notification.create({
        data: {
          userId, type: 'order_pending',
          title: 'New Order Awaiting Confirmation',
          message: `${order.salesman?.name || 'An employee'} submitted order ${order.orderNumber} (₹${order.finalAmount.toLocaleString()}) for confirmation`,
          entityType: 'Order', entityId: order.id, createdBy: req.user.id
        }
      });
    }

    res.status(201).json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update order
app.put('/api/orders/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { items, ...orderData } = req.body;

    // Get existing order
    const existingOrder = await prisma.order.findUnique({
      where: { id },
      include: { items: true }
    });

    if (!existingOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Only the order's own salesman, or someone with orders edit permission, may edit it.
    if (!canAccessOwnOrPermitted(req.user, existingOrder.salesmanId, 'orders', 'edit')) {
      return res.status(403).json({ error: 'Cannot edit another employee\'s order' });
    }

    // Once confirmed (no longer pending), only someone with orders edit
    // permission can still change it — the owning employee cannot.
    if (existingOrder.orderStatus !== 'pending' && !req.user.roleRef?.permissions?.orders?.edit) {
      return res.status(403).json({ error: 'Cannot edit an order after it has been confirmed' });
    }

    const result = await prisma.$transaction(async (tx) => {
      // Only replace items when the request actually sent a new item list —
      // a partial update must not wipe them.
      if (items) {
        await tx.orderItem.deleteMany({
          where: { orderId: id }
        });
      }

      // Update order with new items
      const order = await tx.order.update({
        where: { id },
        data: {
          ...orderData,
          items: items ? {
            create: items.map(item => ({
              productId: item.productId,
              productName: item.productName,
              quantity: item.quantity,
              price: item.price,
              total: item.total,
              hsnCode: item.hsnCode,
              batchNo: item.batchNo,
              expDate: item.expDate,
              mfgDate: item.mfgDate,
              unit: item.unit,
              availability: item.availability || 'available'
            }))
          } : undefined
        },
        include: {
          items: { include: { product: true } },
          salesman: { select: { id: true, name: true } },
          branch: true
        }
      });

      return order;
    });

    createAuditLog(req.user.id, 'CREATE', 'Order', result.id, null, { orderNumber: result.orderNumber, amount: result.finalAmount }, req.ip);

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve order (Admin + Branch Manager) - Converts to Tax Invoice/Sale
app.put('/api/orders/:id/approve', authMiddleware, requirePermission('orders', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const orderCheck = await prisma.order.findUnique({ where: { id: req.params.id } });
      if (!orderCheck || orderCheck.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only approve orders for your branch' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const orderCheck = await prisma.order.findUnique({ where: { id: req.params.id } });
      if (!orderCheck || !teamIds.includes(orderCheck.salesmanId)) {
        return res.status(403).json({ error: 'Can only approve orders from your team' });
      }
    }

    const { id } = req.params;

    const result = await prisma.$transaction(async (tx) => {
      // Get order with items
      const order = await tx.order.findUnique({
        where: { id },
        include: { items: true }
      });

      if (!order) {
        throw new Error('Order not found');
      }

      if (order.orderStatus !== 'pending') {
        throw new Error('Order is not pending');
      }

      // Generate serial-wise tax invoice number
      const billNumber = await generateNextDocNumber(tx, 'sale', 'billNumber', 'INV');

      // Find or create customer by phone
      let customer = null;
      if (order.customerPhone) {
        customer = await tx.customer.findUnique({
          where: { phone: order.customerPhone }
        });

        if (!customer) {
          customer = await tx.customer.create({
            data: {
              name: order.customerName,
              phone: order.customerPhone,
              email: order.customerEmail || null,
              address: order.customerAddress || null,
              gstin: order.customerGSTIN || null,
              pan: order.customerPAN || null,
              // Belongs to the salesman who took the order, not whoever
              // (e.g. an admin) is approving it right now.
              createdBy: order.salesmanId
            }
          });
        }
      }

      // Create sale from order with payment info carried over
      const sale = await tx.sale.create({
        data: {
          billNumber,
          salesmanId: order.salesmanId,
          branchId: order.branchId,
          customerId: customer?.id || null,
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerEmail: order.customerEmail,
          customerAddress: order.customerAddress,
          customerGSTIN: order.customerGSTIN,
          customerPAN: order.customerPAN,
          totalAmount: order.totalAmount,
          discount: order.discount,
          finalAmount: order.finalAmount,
          amountPaid: order.amountPaid || 0,
          balanceDue: order.balanceDue || order.finalAmount,
          paymentStatus: order.paymentStatus || 'unpaid',
          cgstRate: order.cgstRate,
          sgstRate: order.sgstRate,
          paymentMethod: order.paymentMethod,
          status: 'approved',
          approvedBy: req.user.id,
          approvedAt: new Date(),
          deliveryNote: order.deliveryNote,
          modeOfPayment: order.modeOfPayment,
          referenceNo: order.referenceNo,
          otherReferences: order.otherReferences,
          buyersOrderNo: order.buyersOrderNo,
          buyersOrderDate: order.buyersOrderDate,
          dispatchDocNo: order.dispatchDocNo,
          deliveryNoteDate: order.deliveryNoteDate,
          dispatchedThrough: order.dispatchedThrough,
          destination: order.destination,
          poNumber: order.poNumber,
          vehicleNo: order.vehicleNo,
          items: {
            create: order.items.map(item => ({
              productId: item.productId,
              productName: item.productName,
              quantity: item.quantity,
              price: item.price,
              total: item.total,
              hsnCode: item.hsnCode,
              batchNo: item.batchNo,
              expDate: item.expDate,
              mfgDate: item.mfgDate,
              unit: item.unit
            }))
          }
        }
      });

      // Update customer ledger if customer exists
      if (customer) {
        const amountPaid = order.amountPaid || 0;
        const balanceToAdd = order.finalAmount - amountPaid;
        const newBalance = customer.currentBalance + balanceToAdd;

        // Create transaction for sale
        await tx.customerTransaction.create({
          data: {
            customerId: customer.id,
            saleId: sale.id,
            type: 'sale',
            amount: order.finalAmount,
            balanceAfter: customer.currentBalance + order.finalAmount,
            description: `Invoice ${billNumber} (from Order ${order.orderNumber})`
          }
        });

        // If payment was made with the order, create payment transaction
        if (amountPaid > 0) {
          const payment = await tx.payment.create({
            data: {
              customerId: customer.id,
              saleId: sale.id,
              amount: amountPaid,
              paymentMethod: order.paymentMethod,
              receivedBy: req.user.id,
              notes: `Payment with Order ${order.orderNumber}`
            }
          });

          await tx.customerTransaction.create({
            data: {
              customerId: customer.id,
              saleId: sale.id,
              paymentId: payment.id,
              type: 'payment',
              amount: amountPaid,
              balanceAfter: newBalance,
              description: `Payment for Invoice ${billNumber}`
            }
          });
        }

        await tx.customer.update({
          where: { id: customer.id },
          data: {
            currentBalance: newBalance,
            totalPurchases: { increment: order.finalAmount },
            totalPaid: { increment: amountPaid }
          }
        });
      }

      // Update order status
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          orderStatus: 'converted',
          approvedBy: req.user.id,
          approvedAt: new Date(),
          convertedSaleId: sale.id
        },
        include: {
          items: { include: { product: true } },
          salesman: { select: { id: true, name: true } },
          branch: true
        }
      });

      return { order: updatedOrder, sale };
    });

    createAuditLog(req.user.id, 'APPROVE', 'Order', req.params.id, null, { orderNumber: result.order.orderNumber, convertedSaleId: result.sale.id }, req.ip);

    await prisma.notification.create({
      data: {
        userId: result.order.salesmanId, type: 'order_approved',
        title: 'Order Confirmed',
        message: `Your order ${result.order.orderNumber} has been confirmed and converted to invoice ${result.sale.billNumber}`,
        entityType: 'Order', entityId: result.order.id, createdBy: req.user.id
      }
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reject order (Admin + Branch Manager)
app.put('/api/orders/:id/reject', authMiddleware, requirePermission('orders', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const orderCheck = await prisma.order.findUnique({ where: { id: req.params.id } });
      if (!orderCheck || orderCheck.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only reject orders for your branch' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const orderCheck = await prisma.order.findUnique({ where: { id: req.params.id } });
      if (!orderCheck || !teamIds.includes(orderCheck.salesmanId)) {
        return res.status(403).json({ error: 'Can only reject orders from your team' });
      }
    }

    const { id } = req.params;
    const { rejectionReason } = req.body;

    const order = await prisma.order.update({
      where: { id },
      data: {
        orderStatus: 'rejected',
        rejectionReason: rejectionReason || 'No reason provided',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        items: { include: { product: true } },
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    createAuditLog(req.user.id, 'REJECT', 'Order', id, null, { orderNumber: order.orderNumber, reason: rejectionReason }, req.ip);

    await prisma.notification.create({
      data: {
        userId: order.salesmanId, type: 'order_rejected',
        title: 'Order Rejected',
        message: `Your order ${order.orderNumber} was rejected. ${rejectionReason ? 'Reason: ' + rejectionReason : ''}`,
        entityType: 'Order', entityId: order.id, createdBy: req.user.id
      }
    });

    res.json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete order (only pending orders can be deleted)
app.delete('/api/orders/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const order = await prisma.order.findUnique({
      where: { id }
    });

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (!canAccessOwnOrPermitted(req.user, order.salesmanId, 'orders', 'delete')) {
      return res.status(403).json({ error: 'Cannot delete another employee\'s order' });
    }

    if (order.orderStatus !== 'pending' && !req.user.roleRef?.permissions?.orders?.delete) {
      return res.status(403).json({ error: 'Cannot delete an order after it has been confirmed' });
    }

    await prisma.order.delete({ where: { id } });
    res.json({ message: 'Order deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== EXPENDITURE ROUTES ====================

// IMPORTANT: Specific routes MUST come before :id routes

// Get pending expenditures (Admin + Branch Manager)
app.get('/api/expenditures/pending/all', authMiddleware, requirePermission('expenditures', 'view'), async (req, res) => {
  try {
    let where = { status: 'pending' };
    where = await applyDataScope(where, req.user, { ownerField: 'userId', resolveBranchViaMembership: true });
    const expenditures = await prisma.expenditure.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(expenditures);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get expenditure summary (Admin + Branch Manager)
app.get('/api/expenditures/summary', authMiddleware, requirePermission('expenditures', 'view'), async (req, res) => {
  try {
    const { userId, month, year } = req.query;
    const where = {};
    const summaryScope = req.user.roleRef?.dataScope ?? 'own_records';

    if (summaryScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (managedBranchId) {
        const branchUserIds = await getBranchUserIds(managedBranchId);
        where.userId = userId ? userId : { in: branchUserIds };
      }
    } else if (summaryScope === 'own_team') {
      where.userId = userId ? userId : { in: await getTeamUserIds(req.user.id) };
    } else if (summaryScope === 'all') {
      if (userId) where.userId = userId;
    } else {
      where.userId = req.user.id;
    }

    if (month && year) {
      const startDate = new Date(parseInt(year), parseInt(month) - 1, 1);
      const endDate = new Date(parseInt(year), parseInt(month), 0, 23, 59, 59);
      where.date = {
        gte: startDate,
        lte: endDate
      };
    }

    // Get totals by status
    const [pending, approved, rejected] = await Promise.all([
      prisma.expenditure.aggregate({
        _sum: { amount: true },
        _count: true,
        where: { ...where, status: 'pending' }
      }),
      prisma.expenditure.aggregate({
        _sum: { amount: true },
        _count: true,
        where: { ...where, status: 'approved' }
      }),
      prisma.expenditure.aggregate({
        _sum: { amount: true },
        _count: true,
        where: { ...where, status: 'rejected' }
      })
    ]);

    res.json({
      pending: {
        count: pending._count,
        amount: pending._sum.amount || 0
      },
      approved: {
        count: approved._count,
        amount: approved._sum.amount || 0
      },
      rejected: {
        count: rejected._count,
        amount: rejected._sum.amount || 0
      },
      total: {
        count: pending._count + approved._count + rejected._count,
        amount: (pending._sum.amount || 0) + (approved._sum.amount || 0) + (rejected._sum.amount || 0)
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all expenditures (Admin sees all, Salesman sees own)
app.get('/api/expenditures', authMiddleware, requirePermission('expenditures', 'view'), async (req, res) => {
  try {
    const { userId, status, month, year } = req.query;
    const where = {};
    const listScope = req.user.roleRef?.dataScope ?? 'own_records';

    // Non-admin users can only see their own expenditures
    if (listScope === 'all') {
      if (userId) where.userId = userId;
    } else if (listScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (managedBranchId) {
        const branchUserIds = await getBranchUserIds(managedBranchId);
        where.userId = userId ? userId : { in: branchUserIds };
      } else {
        where.userId = req.user.id;
      }
    } else if (listScope === 'own_team') {
      where.userId = userId ? userId : { in: await getTeamUserIds(req.user.id) };
    } else {
      where.userId = req.user.id;
    }

    if (status) {
      where.status = status;
    }

    // Filter by month and year if provided
    if (month && year) {
      const startDate = new Date(parseInt(year), parseInt(month) - 1, 1);
      const endDate = new Date(parseInt(year), parseInt(month), 0, 23, 59, 59);
      where.date = {
        gte: startDate,
        lte: endDate
      };
    } else if (year) {
      const startDate = new Date(parseInt(year), 0, 1);
      const endDate = new Date(parseInt(year), 11, 31, 23, 59, 59);
      where.date = {
        gte: startDate,
        lte: endDate
      };
    }

    const expenditures = await prisma.expenditure.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(expenditures);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get expenditure by ID
app.get('/api/expenditures/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const expenditure = await prisma.expenditure.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    if (!expenditure) {
      return res.status(404).json({ error: 'Expenditure not found' });
    }

    // Non-admin can only view their own expenditures
    if (!canAccessOwnOrPermitted(req.user, expenditure.userId, 'expenditures', 'view')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    res.json(expenditure);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create expenditure (Salesman)
app.post('/api/expenditures', authMiddleware, async (req, res) => {
  try {
    const { date, description, amount, evidenceFile, evidenceType, evidenceName } = req.body;

    const expenditure = await prisma.expenditure.create({
      data: {
        userId: req.user.id,
        date: new Date(date),
        description,
        amount,
        evidenceFile,
        evidenceType,
        evidenceName
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    res.status(201).json(expenditure);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update expenditure (only pending, by owner)
app.put('/api/expenditures/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { date, description, amount, evidenceFile, evidenceType, evidenceName } = req.body;

    const existing = await prisma.expenditure.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Expenditure not found' });
    }

    if (!canAccessOwnOrPermitted(req.user, existing.userId, 'expenditures', 'edit')) {
      return res.status(403).json({ error: 'Cannot edit other user\'s expenditure' });
    }

    if (existing.status !== 'pending') {
      return res.status(403).json({ error: 'Cannot edit approved/rejected expenditure' });
    }

    const expenditure = await prisma.expenditure.update({
      where: { id },
      data: {
        date: date ? new Date(date) : undefined,
        description,
        amount,
        evidenceFile,
        evidenceType,
        evidenceName
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    res.json(expenditure);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete expenditure (only pending, by owner)
app.delete('/api/expenditures/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.expenditure.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Expenditure not found' });
    }

    if (!canAccessOwnOrPermitted(req.user, existing.userId, 'expenditures', 'delete')) {
      return res.status(403).json({ error: 'Cannot delete other user\'s expenditure' });
    }

    if (existing.status !== 'pending' && !req.user.roleRef?.permissions?.expenditures?.delete) {
      return res.status(403).json({ error: 'Cannot delete approved/rejected expenditure' });
    }

    await prisma.expenditure.delete({ where: { id } });
    res.json({ message: 'Expenditure deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve expenditure (Admin + Account Manager + Branch Manager)
app.put('/api/expenditures/:id/approve', authMiddleware, requirePermission('expenditures', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const exp = await prisma.expenditure.findUnique({ where: { id: req.params.id }, include: { user: { select: { branchId: true } } } });
      if (!exp || exp.user.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only approve expenditures for your branch employees' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const exp = await prisma.expenditure.findUnique({ where: { id: req.params.id } });
      if (!exp || !teamIds.includes(exp.userId)) {
        return res.status(403).json({ error: 'Can only approve expenditures for your team' });
      }
    }

    const { id } = req.params;

    const expenditure = await prisma.expenditure.update({
      where: { id },
      data: {
        status: 'approved',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    createAuditLog(req.user.id, 'APPROVE', 'Expenditure', id, null, { amount: expenditure.amount, userId: expenditure.userId }, req.ip);

    res.json(expenditure);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reject expenditure (Admin + Account Manager + Branch Manager)
app.put('/api/expenditures/:id/reject', authMiddleware, requirePermission('expenditures', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const exp = await prisma.expenditure.findUnique({ where: { id: req.params.id }, include: { user: { select: { branchId: true } } } });
      if (!exp || exp.user.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only reject expenditures for your branch employees' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const exp = await prisma.expenditure.findUnique({ where: { id: req.params.id } });
      if (!exp || !teamIds.includes(exp.userId)) {
        return res.status(403).json({ error: 'Can only reject expenditures for your team' });
      }
    }

    const { id } = req.params;
    const { rejectionReason } = req.body;

    const expenditure = await prisma.expenditure.update({
      where: { id },
      data: {
        status: 'rejected',
        rejectionReason: rejectionReason || 'No reason provided',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    createAuditLog(req.user.id, 'REJECT', 'Expenditure', id, null, { amount: expenditure.amount, reason: rejectionReason }, req.ip);

    res.json(expenditure);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== REPORTS ====================

// Sales report
app.get('/api/reports/sales', authMiddleware, requirePermission('reports', 'view'), async (req, res) => {
  try {
    const { startDate, endDate, branchId, salesmanId } = req.query;

    const where = {};
    if (startDate && endDate) {
      where.saleDate = {
        gte: new Date(startDate),
        lte: new Date(endDate)
      };
    }
    if (branchId) where.branchId = branchId;
    if (salesmanId) where.salesmanId = salesmanId;

    const sales = await prisma.sale.findMany({
      where,
      include: {
        items: true,
        salesman: { select: { id: true, name: true } },
        branch: true
      }
    });

    const totalSales = sales.length;
    const totalAmount = sales.reduce((sum, sale) => sum + sale.finalAmount, 0);

    res.json({
      totalSales,
      totalAmount,
      sales
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== ORGANIZATION MASTER ROUTES ====================

// Get organization details
app.get('/api/organization', authMiddleware, async (req, res) => {
  try {
    const org = await prisma.organization.findFirst({
      include: { documents: true }
    });
    res.json(org);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create or update organization
app.post('/api/organization', authMiddleware, requirePermission('organization', 'create'), async (req, res) => {
  try {
    const existing = await prisma.organization.findFirst();

    let org;
    if (existing) {
      org = await prisma.organization.update({
        where: { id: existing.id },
        data: req.body,
        include: { documents: true }
      });
    } else {
      org = await prisma.organization.create({
        data: req.body,
        include: { documents: true }
      });
    }

    res.json(org);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Upload organization document
app.post('/api/organization/:orgId/documents', authMiddleware, requirePermission('organization', 'create'), async (req, res) => {
  try {
    const { orgId } = req.params;
    const { documentName, documentType, fileData, fileName, fileType } = req.body;

    const doc = await prisma.organizationDocument.create({
      data: {
        organizationId: orgId,
        documentName,
        documentType,
        fileData,
        fileName,
        fileType,
        uploadedBy: req.user.id
      }
    });

    res.status(201).json(doc);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete organization document
app.delete('/api/organization/documents/:docId', authMiddleware, requirePermission('organization', 'delete'), async (req, res) => {
  try {
    const { docId } = req.params;
    await prisma.organizationDocument.delete({ where: { id: docId } });
    res.json({ message: 'Document deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== ATTENDANCE ROUTES ====================

// Check-in
app.post('/api/attendance/check-in', authMiddleware, async (req, res) => {
  try {
    const { photo, location, device } = req.body;
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const day = now.getDate();
    const todayStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const today = new Date(todayStr);
    const endOfDay = new Date(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T23:59:59.999Z`);

    // Check if already checked in today
    const existing = await prisma.attendance.findFirst({
      where: {
        userId: req.user.id,
        date: {
          gte: today,
          lte: endOfDay
        }
      }
    });

    if (existing) {
      return res.status(400).json({ error: 'Already checked in today' });
    }

    // Get IP from request
    const ip = req.headers['x-forwarded-for'] || req.connection?.remoteAddress || req.ip || '';

    const attendance = await prisma.attendance.create({
      data: {
        userId: req.user.id,
        date: today,
        checkInTime: new Date(),
        checkInIp: typeof ip === 'string' ? ip : '',
        checkInDevice: device || '',
        checkInLocation: location || '',
        checkInPhoto: photo || null,
        status: 'present',
        approvalStatus: 'pending'
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    res.status(201).json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Check-out
app.post('/api/attendance/check-out', authMiddleware, async (req, res) => {
  try {
    const { photo, location, device } = req.body;
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const day = now.getDate();
    const todayStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    const today = new Date(todayStr);
    const endOfDay = new Date(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T23:59:59.999Z`);

    const existing = await prisma.attendance.findFirst({
      where: {
        userId: req.user.id,
        date: {
          gte: today,
          lte: endOfDay
        }
      }
    });

    if (!existing) {
      return res.status(400).json({ error: 'Not checked in today' });
    }

    if (existing.checkOutTime) {
      return res.status(400).json({ error: 'Already checked out today' });
    }

    const ip = req.headers['x-forwarded-for'] || req.connection?.remoteAddress || req.ip || '';
    const checkOutTime = new Date();

    // Calculate total hours
    const checkInTime = new Date(existing.checkInTime);
    const totalHours = (checkOutTime - checkInTime) / (1000 * 60 * 60);

    // Determine status based on hours
    let status = 'present';
    if (totalHours < 4) {
      status = 'half_day';
    }

    const attendance = await prisma.attendance.update({
      where: { id: existing.id },
      data: {
        checkOutTime,
        checkOutIp: typeof ip === 'string' ? ip : '',
        checkOutDevice: device || '',
        checkOutLocation: location || '',
        checkOutPhoto: photo || null,
        totalHours: parseFloat(totalHours.toFixed(2)),
        status
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get today's attendance for current user
app.get('/api/attendance/today', authMiddleware, async (req, res) => {
  try {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const day = now.getDate();
    const startOfDay = new Date(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`);
    const endOfDay = new Date(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T23:59:59.999Z`);

    const attendance = await prisma.attendance.findFirst({
      where: {
        userId: req.user.id,
        date: {
          gte: startOfDay,
          lte: endOfDay
        }
      }
    });

    res.json(attendance || null);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get my attendance history
app.get('/api/attendance/my-history', authMiddleware, async (req, res) => {
  try {
    const { month, year } = req.query;
    const where = { userId: req.user.id };

    if (month && year) {
      const startDate = new Date(parseInt(year), parseInt(month) - 1, 1);
      const endDate = new Date(parseInt(year), parseInt(month), 0);
      where.date = { gte: startDate, lte: endDate };
    }

    const attendance = await prisma.attendance.findMany({
      where,
      orderBy: { date: 'desc' }
    });

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all attendance (Admin + Account Manager + Branch Manager)
app.get('/api/attendance/all', authMiddleware, requirePermission('attendanceManagement', 'view'), async (req, res) => {
  try {
    const { userId, date, month, year, approvalStatus } = req.query;
    const where = {};
    const allScope = req.user.roleRef?.dataScope ?? 'own_records';

    if (allScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (managedBranchId) {
        const branchUserIds = await getBranchUserIds(managedBranchId);
        where.userId = userId ? userId : { in: branchUserIds };
      }
    } else if (allScope === 'own_team') {
      where.userId = userId ? userId : { in: await getTeamUserIds(req.user.id) };
    } else if (allScope === 'all') {
      if (userId) where.userId = userId;
    } else {
      where.userId = req.user.id;
    }

    if (approvalStatus) where.approvalStatus = approvalStatus;

    if (date) {
      const dStart = new Date(date + 'T00:00:00.000Z');
      const dEnd = new Date(dStart);
      dEnd.setUTCDate(dEnd.getUTCDate() + 1);
      where.date = { gte: dStart, lt: dEnd };
    } else if (month && year) {
      const startDate = new Date(parseInt(year), parseInt(month) - 1, 1);
      const endDate = new Date(parseInt(year), parseInt(month), 0);
      where.date = { gte: startDate, lte: endDate };
    }

    const attendance = await prisma.attendance.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, role: true, profilePhoto: true } }
      },
      orderBy: [{ date: 'desc' }, { checkInTime: 'desc' }]
    });

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get pending attendance approvals (Admin + Account Manager + Branch Manager)
app.get('/api/attendance/pending', authMiddleware, requirePermission('attendanceManagement', 'view'), async (req, res) => {
  try {
    let where = { approvalStatus: 'pending' };
    where = await applyDataScope(where, req.user, { ownerField: 'userId', resolveBranchViaMembership: true });
    const attendance = await prisma.attendance.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, role: true, profilePhoto: true } }
      },
      orderBy: { date: 'desc' }
    });

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve attendance (Admin + Account Manager + Branch Manager)
app.put('/api/attendance/:id/approve', authMiddleware, requirePermission('attendanceManagement', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const att = await prisma.attendance.findUnique({ where: { id: req.params.id }, include: { user: { select: { branchId: true } } } });
      if (!att || att.user.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only approve attendance for your branch employees' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const att = await prisma.attendance.findUnique({ where: { id: req.params.id } });
      if (!att || !teamIds.includes(att.userId)) {
        return res.status(403).json({ error: 'Can only approve attendance for your team' });
      }
    }

    const { id } = req.params;
    const attendance = await prisma.attendance.update({
      where: { id },
      data: {
        approvalStatus: 'approved',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    createAuditLog(req.user.id, 'APPROVE', 'Attendance', id, null, { userId: attendance.userId }, req.ip);

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reject attendance (Admin + Account Manager + Branch Manager)
app.put('/api/attendance/:id/reject', authMiddleware, requirePermission('attendanceManagement', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const att = await prisma.attendance.findUnique({ where: { id: req.params.id }, include: { user: { select: { branchId: true } } } });
      if (!att || att.user.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only reject attendance for your branch employees' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const att = await prisma.attendance.findUnique({ where: { id: req.params.id } });
      if (!att || !teamIds.includes(att.userId)) {
        return res.status(403).json({ error: 'Can only reject attendance for your team' });
      }
    }

    const { id } = req.params;
    const { notes } = req.body;

    const attendance = await prisma.attendance.update({
      where: { id },
      data: {
        approvalStatus: 'rejected',
        approvedBy: req.user.id,
        approvedAt: new Date(),
        notes: notes || 'Rejected by admin'
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true } }
      }
    });

    createAuditLog(req.user.id, 'REJECT', 'Attendance', id, null, { userId: attendance.userId, notes }, req.ip);

    res.json(attendance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get attendance summary (Admin + Account Manager + Branch Manager)
app.get('/api/attendance/summary', authMiddleware, requirePermission('attendanceManagement', 'view'), async (req, res) => {
  try {
    const { month, year } = req.query;
    const m = parseInt(month) || new Date().getMonth() + 1;
    const y = parseInt(year) || new Date().getFullYear();

    const startDate = new Date(y, m - 1, 1);
    const endDate = new Date(y, m, 0);

    // Branch manager: scope to their branch users
    let userFilter = {};
    const summaryDataScope = req.user.roleRef?.dataScope ?? 'own_records';
    if (summaryDataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (managedBranchId) {
        const branchUserIds = await getBranchUserIds(managedBranchId);
        userFilter = { userId: { in: branchUserIds } };
      }
    } else if (summaryDataScope === 'own_team') {
      userFilter = { userId: { in: await getTeamUserIds(req.user.id) } };
    } else if (summaryDataScope !== 'all') {
      userFilter = { userId: req.user.id };
    }

    const [present, absent, halfDay, late, pending] = await Promise.all([
      prisma.attendance.count({ where: { ...userFilter, date: { gte: startDate, lte: endDate }, status: 'present' } }),
      prisma.attendance.count({ where: { ...userFilter, date: { gte: startDate, lte: endDate }, status: 'absent' } }),
      prisma.attendance.count({ where: { ...userFilter, date: { gte: startDate, lte: endDate }, status: 'half_day' } }),
      prisma.attendance.count({ where: { ...userFilter, date: { gte: startDate, lte: endDate }, status: 'late' } }),
      prisma.attendance.count({ where: { ...userFilter, date: { gte: startDate, lte: endDate }, approvalStatus: 'pending' } })
    ]);

    // Get today's attendance count
    const nowAtt = new Date();
    const todayAttStr = `${nowAtt.getFullYear()}-${String(nowAtt.getMonth() + 1).padStart(2, '0')}-${String(nowAtt.getDate()).padStart(2, '0')}`;
    const todayAtt = new Date(todayAttStr + 'T00:00:00.000Z');
    const nextDayAtt = new Date(todayAtt);
    nextDayAtt.setUTCDate(nextDayAtt.getUTCDate() + 1);
    const todayPresent = await prisma.attendance.count({
      where: { date: { gte: todayAtt, lt: nextDayAtt } }
    });
    const totalUsers = await prisma.user.count();

    res.json({
      present,
      absent,
      halfDay,
      late,
      pending,
      todayPresent,
      totalUsers,
      month: m,
      year: y
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== FEATURE 2: SALES RETURNS ====================

app.get('/api/sales-returns', authMiddleware, requirePermission('salesReturns', 'view'), async (req, res) => {
  try {
    const returns = await prisma.salesReturn.findMany({
      include: { sale: true, customer: true, items: { include: { product: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(returns);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/sales-returns', authMiddleware, requirePermission('salesReturns', 'create'), async (req, res) => {
  try {
    const { saleId, customerId, reason, items } = req.body;
    const totalAmount = items.reduce((s, i) => s + i.total, 0);
    const count = await prisma.salesReturn.count();
    const returnNumber = `RET-${String(count + 1).padStart(6, '0')}`;
    const result = await prisma.salesReturn.create({
      data: { returnNumber, saleId, customerId, reason, totalAmount, items: { create: items } },
      include: { items: true }
    });

    createAuditLog(req.user.id, 'CREATE', 'SalesReturn', result.id, null, { returnNumber, saleId, totalAmount }, req.ip);

    res.json(result);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/sales-returns/:id/approve', authMiddleware, requirePermission('salesReturns', 'edit'), async (req, res) => {
  try {
    const ret = await prisma.salesReturn.update({
      where: { id: req.params.id },
      data: { status: 'approved', approvedBy: req.user.id, approvedAt: new Date() },
      include: { items: true }
    });
    // Restore stock to company
    for (const item of ret.items) {
      await prisma.companyStock.upsert({
        where: { productId: item.productId },
        update: { quantity: { increment: item.quantity } },
        create: { productId: item.productId, quantity: item.quantity }
      });
    }
    // Create credit note transaction
    if (ret.customerId) {
      await prisma.customer.update({
        where: { id: ret.customerId },
        data: { currentBalance: { decrement: ret.totalAmount } }
      });
      const cust = await prisma.customer.findUnique({ where: { id: ret.customerId } });
      await prisma.customerTransaction.create({
        data: { customerId: ret.customerId, saleId: ret.saleId, type: 'refund', amount: ret.totalAmount, balanceAfter: cust.currentBalance, description: `Sales Return ${ret.returnNumber}` }
      });
    }

    createAuditLog(req.user.id, 'APPROVE', 'SalesReturn', req.params.id, null, { returnNumber: ret.returnNumber, totalAmount: ret.totalAmount }, req.ip);

    res.json(ret);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/sales-returns/:id/reject', authMiddleware, requirePermission('salesReturns', 'edit'), async (req, res) => {
  try {
    const ret = await prisma.salesReturn.update({
      where: { id: req.params.id },
      data: { status: 'rejected', approvedBy: req.user.id, approvedAt: new Date() }
    });

    createAuditLog(req.user.id, 'REJECT', 'SalesReturn', req.params.id, null, null, req.ip);

    res.json(ret);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 3: LOW STOCK ALERTS ====================

app.get('/api/stock-alerts', authMiddleware, requirePermission('stockAlerts', 'view'), async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      where: { reorderPoint: { not: null } },
      include: { companyStock: true, branchStocks: true }
    });
    const alerts = products.filter(p => {
      const totalQty = (p.companyStock?.quantity || 0) + p.branchStocks.reduce((s, b) => s + b.quantity, 0);
      return totalQty <= (p.reorderPoint || 0);
    }).map(p => ({
      ...p,
      totalStock: (p.companyStock?.quantity || 0) + p.branchStocks.reduce((s, b) => s + b.quantity, 0),
    }));
    res.json(alerts);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/products/:id/reorder-point', authMiddleware, requirePermission('products', 'edit'), async (req, res) => {
  try {
    const product = await prisma.product.update({
      where: { id: req.params.id },
      data: { reorderPoint: req.body.reorderPoint }
    });
    res.json(product);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 4: PAYROLL PROCESSING ====================

app.post('/api/payroll/generate', authMiddleware, requirePermission('payroll', 'view'), async (req, res) => {
  try {
    const { month, year } = req.body;
    const employees = await prisma.user.findMany({ where: { NOT: await whereModulePermission('roles', 'edit', ['stock_manager']) } });
    const daysInMonth = new Date(year, month, 0).getDate();
    const payroll = [];

    for (const emp of employees) {
      const attendance = await prisma.attendance.findMany({
        where: { userId: emp.id, date: { gte: new Date(year, month - 1, 1), lte: new Date(year, month - 1, daysInMonth) } }
      });
      const presentDays = attendance.filter(a => a.status === 'present').length;
      const halfDays = attendance.filter(a => a.status === 'half_day').length;
      const lateDays = attendance.filter(a => a.status === 'late').length;
      const paidDays = presentDays + lateDays + halfDays * 0.5;
      const lopDays = Math.max(0, daysInMonth - paidDays);
      const prorateFactor = daysInMonth > 0 ? paidDays / daysInMonth : 1;

      const totalEarningFull = (emp.basicSalary || 0) + (emp.houseRentAllowance || 0) + (emp.conveyanceAllowance || 0) +
        (emp.medicalAllowance || 0) + (emp.uniformAllowance || 0) + (emp.educationAllowance || 0) +
        (emp.ltaAllowance || 0) + (emp.specialAllowance || 0);
      const totalEarning = Math.round(totalEarningFull * prorateFactor);
      const pTax = 200;
      const pf = emp.pfDeduction || 0;
      const netPay = totalEarning - pTax - pf;

      payroll.push({
        employeeId: emp.id, employeeName: emp.name, employeeCode: emp.employeeCode,
        designation: emp.designation, bankName: emp.bankName, bankAccountNo: emp.bankAccountNo,
        bankIfsc: emp.bankIfscCode, daysInMonth, presentDays, halfDays, lateDays, paidDays, lopDays,
        grossSalary: totalEarningFull, proratedEarning: totalEarning, pTax, pf,
        lopDeduction: totalEarningFull - totalEarning, netPay, month, year
      });
    }
    res.json(payroll);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 6: PRODUCT EXPIRY TRACKING ====================

app.get('/api/product-batches', authMiddleware, requirePermission('expiryTracking', 'view'), async (req, res) => {
  try {
    const { daysToExpiry } = req.query;
    const where = {};
    if (daysToExpiry) {
      const futureDate = new Date();
      futureDate.setDate(futureDate.getDate() + parseInt(daysToExpiry));
      where.expDate = { lte: futureDate };
      where.quantity = { gt: 0 };
    }
    const batches = await prisma.productBatch.findMany({
      where, include: { product: true, branch: true }, orderBy: { expDate: 'asc' }
    });
    res.json(batches);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/product-batches', authMiddleware, requirePermission('expiryTracking', 'create'), async (req, res) => {
  try {
    const { productId, batchNo, mfgDate, expDate, quantity, branchId } = req.body;

    if (!productId || !batchNo?.trim() || !expDate || quantity == null || quantity === '') {
      return res.status(400).json({ error: 'Product, batch number, expiry date, and quantity are all required.' });
    }

    const batch = await prisma.productBatch.create({
      data: {
        productId,
        batchNo: batchNo.trim(),
        mfgDate: mfgDate ? new Date(mfgDate) : undefined,
        expDate: new Date(expDate),
        quantity: parseInt(quantity, 10) || 0,
        branchId: branchId || undefined,
      },
    });
    res.json(batch);
  } catch (error) {
    // Surface the two failures a user can actually act on with a plain-English
    // message; anything else stays generic so raw Prisma/DB internals never
    // reach the browser, while the real error is still logged for debugging.
    if (error.code === 'P2002') {
      return res.status(400).json({ error: 'This product already has a batch with that batch number.' });
    }
    if (error.code === 'P2003') {
      return res.status(400).json({ error: 'The selected product or branch no longer exists.' });
    }
    console.error('Failed to create product batch:', error);
    res.status(500).json({ error: 'Failed to create batch. Please check the details and try again.' });
  }
});

// ==================== FEATURE 7: SALESMAN PERFORMANCE ====================

app.get('/api/performance/salesman', authMiddleware, async (req, res) => {
  try {
    const { month, year } = req.query;
    const m = parseInt(month) || new Date().getMonth() + 1;
    const y = parseInt(year) || new Date().getFullYear();
    const startDate = new Date(y, m - 1, 1);
    const endDate = new Date(y, m, 0);

    const salesmen = await prisma.user.findMany({ where: await whereFieldStaff(), include: { branch: true } });
    const performance = [];

    for (const sm of salesmen) {
      const sales = await prisma.sale.findMany({
        where: { salesmanId: sm.id, status: 'approved', saleDate: { gte: startDate, lte: endDate } }
      });
      const totalSales = sales.length;
      const totalAmount = sales.reduce((s, sale) => s + sale.finalAmount, 0);
      const totalCollected = sales.reduce((s, sale) => s + sale.amountPaid, 0);
      const attendance = await prisma.attendance.count({
        where: { userId: sm.id, date: { gte: startDate, lte: endDate }, status: { in: ['present', 'late'] } }
      });

      performance.push({
        id: sm.id, name: sm.name, branch: sm.branch?.name || 'N/A',
        totalSales, totalAmount, totalCollected, outstanding: totalAmount - totalCollected,
        presentDays: attendance, avgSalePerDay: attendance > 0 ? Math.round(totalAmount / attendance) : 0
      });
    }
    performance.sort((a, b) => b.totalAmount - a.totalAmount);
    res.json(performance);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 8: PURCHASE/SUPPLIER MANAGEMENT ====================

app.get('/api/suppliers', authMiddleware, async (req, res) => {
  try {
    const suppliers = await prisma.supplier.findMany({ orderBy: { name: 'asc' } });
    res.json(suppliers);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/suppliers', authMiddleware, async (req, res) => {
  try {
    const supplier = await prisma.supplier.create({ data: req.body });
    res.json(supplier);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/suppliers/:id', authMiddleware, async (req, res) => {
  try {
    const supplier = await prisma.supplier.update({ where: { id: req.params.id }, data: req.body });
    res.json(supplier);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.delete('/api/suppliers/:id', authMiddleware, async (req, res) => {
  try {
    await prisma.supplier.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/purchases', authMiddleware, requirePermission('purchases', 'view'), async (req, res) => {
  try {
    const purchases = await prisma.purchase.findMany({
      include: { supplier: true, items: { include: { product: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(purchases);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/purchases', authMiddleware, requirePermission('purchases', 'create'), async (req, res) => {
  try {
    const { supplierId, items, totalAmount, discount, finalAmount, cgstRate, sgstRate, amountPaid, notes } = req.body;
    const count = await prisma.purchase.count();
    const purchaseNumber = `PUR-${String(count + 1).padStart(6, '0')}`;
    const purchase = await prisma.purchase.create({
      data: {
        purchaseNumber, supplierId, totalAmount, discount, finalAmount, cgstRate, sgstRate,
        amountPaid: amountPaid || 0, balanceDue: finalAmount - (amountPaid || 0),
        paymentStatus: amountPaid >= finalAmount ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid',
        notes,
        items: {
          create: items.map((item) => ({
            productId: item.productId,
            productName: item.productName,
            quantity: item.quantity,
            price: item.price,
            total: item.quantity * item.price,
            batchNo: item.batchNo,
            expDate: item.expDate,
            mfgDate: item.mfgDate,
          })),
        }
      },
      include: { items: true, supplier: true }
    });
    // Add stock to company
    for (const item of items) {
      await prisma.companyStock.upsert({
        where: { productId: item.productId },
        update: { quantity: { increment: item.quantity } },
        create: { productId: item.productId, quantity: item.quantity }
      });
    }

    createAuditLog(req.user.id, 'CREATE', 'Purchase', purchase.id, null, { purchaseNumber: purchase.purchaseNumber, amount: purchase.finalAmount }, req.ip);

    res.json(purchase);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Payment Out — money paid to a supplier. Mirrors the customer-facing
// /api/payments: records a SupplierPayment and, when tied to a purchase,
// updates that purchase's amountPaid/balanceDue/paymentStatus.
app.get('/api/supplier-payments', authMiddleware, requirePermission('purchases', 'view'), async (req, res) => {
  try {
    const { supplierId } = req.query;
    const payments = await prisma.supplierPayment.findMany({
      where: supplierId ? { supplierId } : undefined,
      include: { supplier: true, purchase: true },
      orderBy: { paymentDate: 'desc' }
    });
    res.json(payments);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/supplier-payments', authMiddleware, requirePermission('purchases', 'create'), async (req, res) => {
  try {
    const { supplierId, purchaseId, amount, paymentMethod, referenceNo, notes } = req.body;

    if (!supplierId || !amount || amount <= 0) {
      return res.status(400).json({ error: 'Supplier and a positive amount are required' });
    }

    const result = await prisma.$transaction(async (tx) => {
      if (purchaseId) {
        const purchase = await tx.purchase.findUnique({ where: { id: purchaseId } });
        if (!purchase) throw new Error('Purchase not found');

        const newAmountPaid = purchase.amountPaid + amount;
        const newBalanceDue = Math.max(0, purchase.finalAmount - newAmountPaid);
        await tx.purchase.update({
          where: { id: purchaseId },
          data: {
            amountPaid: newAmountPaid,
            balanceDue: newBalanceDue,
            paymentStatus: newBalanceDue <= 0 ? 'paid' : newAmountPaid > 0 ? 'partial' : 'unpaid',
          },
        });
      }

      return tx.supplierPayment.create({
        data: {
          supplierId, purchaseId: purchaseId || null, amount,
          paymentMethod: paymentMethod || 'cash', referenceNo, notes,
          paidBy: req.user.id,
        },
        include: { supplier: true, purchase: true },
      });
    });

    createAuditLog(req.user.id, 'CREATE', 'SupplierPayment', result.id, null, { supplierId, purchaseId, amount }, req.ip);

    res.json(result);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 10: DAILY COLLECTION REPORT ====================

app.get('/api/reports/daily-collection', authMiddleware, requirePermission('reports', 'view'), async (req, res) => {
  try {
    const { date } = req.query;
    const targetDate = date ? new Date(date) : new Date();
    const startOfDay = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate());
    const endOfDay = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate() + 1);

    const payments = await prisma.payment.findMany({
      where: { paymentDate: { gte: startOfDay, lt: endOfDay } },
      include: { customer: true }
    });

    const sales = await prisma.sale.findMany({
      where: { saleDate: { gte: startOfDay, lt: endOfDay }, status: 'approved' },
      include: { salesman: true }
    });

    const bySalesman = {};
    sales.forEach(s => {
      if (!bySalesman[s.salesmanId]) bySalesman[s.salesmanId] = { name: s.salesman.name, sales: 0, amount: 0, collected: 0 };
      bySalesman[s.salesmanId].sales++;
      bySalesman[s.salesmanId].amount += s.finalAmount;
      bySalesman[s.salesmanId].collected += s.amountPaid;
    });

    const byMethod = { cash: 0, card: 0, upi: 0, credit: 0 };
    payments.forEach(p => { byMethod[p.paymentMethod] = (byMethod[p.paymentMethod] || 0) + p.amount; });

    res.json({
      date: startOfDay, totalSales: sales.length,
      totalSaleAmount: sales.reduce((s, sale) => s + sale.finalAmount, 0),
      totalCollected: payments.reduce((s, p) => s + p.amount, 0),
      paymentsByMethod: byMethod, bySalesman: Object.values(bySalesman), payments
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 12: LEAVE MANAGEMENT ====================

app.get('/api/leaves', authMiddleware, requirePermission('leaveManagement', 'view'), async (req, res) => {
  try {
    let where = {};
    where = await applyDataScope(where, req.user, { ownerField: 'userId', resolveBranchViaMembership: true });
    if (req.query.status) where.status = req.query.status;
    const leaves = await prisma.leaveRequest.findMany({
      where, include: { user: { select: { id: true, name: true, email: true, employeeCode: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(leaves);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/leaves', authMiddleware, async (req, res) => {
  try {
    const { leaveType, startDate, endDate, reason } = req.body;
    const start = new Date(startDate);
    const end = new Date(endDate);
    const totalDays = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;
    const leave = await prisma.leaveRequest.create({
      data: { userId: req.user.id, leaveType, startDate: start, endDate: end, totalDays, reason }
    });
    res.json(leave);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/leaves/:id/approve', authMiddleware, requirePermission('leaveManagement', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const leaveCheck = await prisma.leaveRequest.findUnique({ where: { id: req.params.id }, include: { user: { select: { branchId: true } } } });
      if (!leaveCheck || leaveCheck.user.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only approve leaves for your branch employees' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const leaveCheck = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
      if (!leaveCheck || !teamIds.includes(leaveCheck.userId)) {
        return res.status(403).json({ error: 'Can only approve leaves for your team' });
      }
    }
    const leave = await prisma.leaveRequest.update({
      where: { id: req.params.id },
      data: { status: 'approved', approvedBy: req.user.id, approvedAt: new Date() }
    });

    createAuditLog(req.user.id, 'APPROVE', 'LeaveRequest', req.params.id, null, { userId: leave.userId, leaveType: leave.leaveType }, req.ip);

    res.json(leave);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/leaves/:id/reject', authMiddleware, requirePermission('leaveManagement', 'edit'), async (req, res) => {
  try {
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      const leaveCheck = await prisma.leaveRequest.findUnique({ where: { id: req.params.id }, include: { user: { select: { branchId: true } } } });
      if (!leaveCheck || leaveCheck.user.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only reject leaves for your branch employees' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      const leaveCheck = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
      if (!leaveCheck || !teamIds.includes(leaveCheck.userId)) {
        return res.status(403).json({ error: 'Can only reject leaves for your team' });
      }
    }
    const leave = await prisma.leaveRequest.update({
      where: { id: req.params.id },
      data: { status: 'rejected', approvedBy: req.user.id, approvedAt: new Date(), rejectionReason: req.body.reason }
    });

    createAuditLog(req.user.id, 'REJECT', 'LeaveRequest', req.params.id, null, { userId: leave.userId, reason: req.body.reason }, req.ip);

    res.json(leave);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 13: DAMAGE/WASTAGE TRACKING ====================

app.get('/api/damages', authMiddleware, requirePermission('damageTracking', 'view'), async (req, res) => {
  try {
    let where = {};
    where = await applyDataScope(where, req.user, { branchField: 'branchId' });
    const damages = await prisma.damageRecord.findMany({
      where,
      include: { product: true, branch: true, reportedByUser: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(damages);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/damages', authMiddleware, requirePermission('damageTracking', 'create'), async (req, res) => {
  try {
    const { productId, branchId, quantity, reason } = req.body;
    const damage = await prisma.damageRecord.create({
      data: { productId, branchId: branchId || null, quantity, reason, reportedBy: req.user.id }
    });
    res.json(damage);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/damages/:id/approve', authMiddleware, requirePermission('damageTracking', 'edit'), async (req, res) => {
  try {
    const damage = await prisma.damageRecord.findUnique({ where: { id: req.params.id } });
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (!damage || damage.branchId !== managedBranchId) {
        return res.status(403).json({ error: 'Can only approve damages for your branch' });
      }
    } else if (req.user.roleRef?.dataScope === 'own_team') {
      const teamIds = await getTeamUserIds(req.user.id);
      if (!damage || !teamIds.includes(damage.reportedBy)) {
        return res.status(403).json({ error: 'Can only approve damages reported by your team' });
      }
    }
    // Deduct stock
    if (damage.branchId) {
      await prisma.branchStock.updateMany({
        where: { branchId: damage.branchId, productId: damage.productId },
        data: { quantity: { decrement: damage.quantity } }
      });
    } else {
      await prisma.companyStock.update({
        where: { productId: damage.productId },
        data: { quantity: { decrement: damage.quantity } }
      });
    }
    const updated = await prisma.damageRecord.update({
      where: { id: req.params.id },
      data: { status: 'approved', approvedBy: req.user.id, approvedAt: new Date() }
    });

    createAuditLog(req.user.id, 'APPROVE', 'DamageRecord', req.params.id, null, { productId: damage.productId, quantity: damage.quantity }, req.ip);

    res.json(updated);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 14: CUSTOMER CREDIT LIMIT ====================

app.put('/api/customers/:id/credit-limit', authMiddleware, async (req, res) => {
  try {
    const customer = await prisma.customer.update({
      where: { id: req.params.id },
      data: { creditLimit: req.body.creditLimit }
    });
    res.json(customer);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/customers/credit-check/:customerId', authMiddleware, async (req, res) => {
  try {
    const customer = await prisma.customer.findUnique({ where: { id: req.params.customerId } });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const creditLimit = customer.creditLimit || 0;
    const currentBalance = customer.currentBalance || 0;
    const availableCredit = creditLimit > 0 ? creditLimit - currentBalance : Infinity;
    res.json({ creditLimit, currentBalance, availableCredit, canPurchase: availableCredit > 0 });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== FEATURE 15: AUDIT LOG ====================

app.get('/api/audit-logs', authMiddleware, requirePermission('auditLog', 'view'), async (req, res) => {
  try {
    const { entity, action, userId, limit: lmt } = req.query;
    const where = {};
    if (entity) where.entity = entity;
    if (action) where.action = action;
    if (userId) where.userId = userId;
    const logs = await prisma.auditLog.findMany({
      where, include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' }, take: parseInt(lmt) || 100
    });
    res.json(logs);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Helper to create audit log
async function createAuditLog(userId, action, entity, entityId, oldValues, newValues, ipAddress) {
  try {
    await prisma.auditLog.create({
      data: { userId, action, entity, entityId, oldValues: oldValues ? JSON.stringify(oldValues) : null, newValues: newValues ? JSON.stringify(newValues) : null, ipAddress }
    });
  } catch (e) { console.error('Audit log error:', e.message); }
}

// Helper to get the branch managed by a user
async function getManagedBranchId(userId) {
  const branch = await prisma.branch.findFirst({ where: { managerId: userId } });
  return branch ? branch.id : null;
}

// Helper to get user IDs in a branch
async function getBranchUserIds(branchId) {
  const users = await prisma.user.findMany({ where: { branchId }, select: { id: true } });
  return users.map(u => u.id);
}

// ==================== STOCK UPDATE REQUEST ROUTES ====================

// Create stock update request (Branch Manager only)
app.post('/api/stock-update-requests', authMiddleware, requirePermission('stockRequests', 'create'), async (req, res) => {
  try {
    const { branchId, productId, requestedQuantity, requestType, reason } = req.body;
    if (req.user.roleRef?.dataScope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (!managedBranchId || managedBranchId !== branchId) {
        return res.status(403).json({ error: 'You can only request changes for your own branch' });
      }
    }
    const current = await prisma.branchStock.findUnique({
      where: { branchId_productId: { branchId, productId } }
    });
    const request = await prisma.stockUpdateRequest.create({
      data: {
        branchId, productId,
        requestType: requestType || 'update_quantity',
        currentQuantity: current?.quantity || 0,
        requestedQuantity,
        reason: reason || null,
        requestedBy: req.user.id
      },
      include: { product: true, branch: true }
    });
    // Notify all admins
    const admins = await prisma.user.findMany({ where: await whereModulePermission('roles', 'edit', ['stock_manager']) });
    for (const admin of admins) {
      await prisma.notification.create({
        data: {
          userId: admin.id, type: 'stock_update_request',
          title: 'Stock Update Request',
          message: `${req.user.name} requested to change ${request.product.name} qty from ${request.currentQuantity || 0} to ${requestedQuantity} at ${request.branch.name}`,
          entityType: 'StockUpdateRequest', entityId: request.id, createdBy: req.user.id
        }
      });
    }
    createAuditLog(req.user.id, 'CREATE', 'StockUpdateRequest', request.id, null, { productId, branchId, requestedQuantity }, req.ip);
    res.status(201).json(request);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get stock update requests
app.get('/api/stock-update-requests', authMiddleware, requirePermission('stockRequests', 'view'), async (req, res) => {
  try {
    const { status, branchId } = req.query;
    let where = {};
    where = await applyDataScope(where, req.user, { branchField: 'branchId' });
    if (status) where.status = status;
    if (branchId && req.user.roleRef?.dataScope === 'all') where.branchId = branchId;
    const requests = await prisma.stockUpdateRequest.findMany({
      where,
      include: {
        product: true, branch: true,
        requestedByUser: { select: { id: true, name: true, email: true, employeeCode: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(requests);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Approve stock update request (Admin only)
app.put('/api/stock-update-requests/:id/approve', authMiddleware, requirePermission('stockRequests', 'edit'), async (req, res) => {
  try {
    const request = await prisma.stockUpdateRequest.findUnique({
      where: { id: req.params.id },
      include: { product: true, branch: true }
    });
    if (!request || request.status !== 'pending') {
      return res.status(400).json({ error: 'Invalid or already processed request' });
    }
    await prisma.$transaction(async (tx) => {
      await tx.branchStock.upsert({
        where: { branchId_productId: { branchId: request.branchId, productId: request.productId } },
        update: { quantity: request.requestedQuantity, lastUpdated: new Date() },
        create: { branchId: request.branchId, productId: request.productId, quantity: request.requestedQuantity }
      });
      await tx.stockUpdateRequest.update({
        where: { id: req.params.id },
        data: { status: 'approved', approvedBy: req.user.id, approvedAt: new Date() }
      });
    });
    await prisma.notification.create({
      data: {
        userId: request.requestedBy, type: 'stock_approved',
        title: 'Stock Update Approved',
        message: `Your request to update ${request.product.name} to qty ${request.requestedQuantity} at ${request.branch.name} has been approved`,
        entityType: 'StockUpdateRequest', entityId: request.id, createdBy: req.user.id
      }
    });
    createAuditLog(req.user.id, 'APPROVE', 'StockUpdateRequest', req.params.id, null, { productId: request.productId, quantity: request.requestedQuantity }, req.ip);
    res.json({ message: 'Stock update approved and applied' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Reject stock update request (Admin only)
app.put('/api/stock-update-requests/:id/reject', authMiddleware, requirePermission('stockRequests', 'edit'), async (req, res) => {
  try {
    const { rejectionReason } = req.body;
    const request = await prisma.stockUpdateRequest.findUnique({
      where: { id: req.params.id },
      include: { product: true, branch: true }
    });
    if (!request || request.status !== 'pending') {
      return res.status(400).json({ error: 'Invalid or already processed request' });
    }
    await prisma.stockUpdateRequest.update({
      where: { id: req.params.id },
      data: { status: 'rejected', approvedBy: req.user.id, approvedAt: new Date(), rejectionReason: rejectionReason || null }
    });
    await prisma.notification.create({
      data: {
        userId: request.requestedBy, type: 'stock_rejected',
        title: 'Stock Update Rejected',
        message: `Your request to update ${request.product.name} at ${request.branch.name} was rejected. ${rejectionReason ? 'Reason: ' + rejectionReason : ''}`,
        entityType: 'StockUpdateRequest', entityId: request.id, createdBy: req.user.id
      }
    });
    createAuditLog(req.user.id, 'REJECT', 'StockUpdateRequest', req.params.id, null, { reason: rejectionReason }, req.ip);
    res.json({ message: 'Stock update request rejected' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== NOTIFICATION ROUTES ====================

app.get('/api/notifications', authMiddleware, requirePermission('notifications', 'view'), async (req, res) => {
  try {
    const where = { userId: req.user.id };
    if (req.query.unreadOnly === 'true') where.isRead = false;
    const notifications = await prisma.notification.findMany({
      where, orderBy: { createdAt: 'desc' }, take: 50
    });
    res.json(notifications);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/notifications/:id/read', authMiddleware, requirePermission('notifications', 'edit'), async (req, res) => {
  try {
    await prisma.notification.update({ where: { id: req.params.id }, data: { isRead: true } });
    res.json({ message: 'Marked as read' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/notifications/read-all', authMiddleware, requirePermission('notifications', 'edit'), async (req, res) => {
  try {
    await prisma.notification.updateMany({ where: { userId: req.user.id, isRead: false }, data: { isRead: true } });
    res.json({ message: 'All marked as read' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/notifications/unread-count', authMiddleware, requirePermission('notifications', 'view'), async (req, res) => {
  try {
    const count = await prisma.notification.count({ where: { userId: req.user.id, isRead: false } });
    res.json({ count });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== GPS TRACKING & ROUTE MANAGEMENT ====================

// Record salesman location (called from mobile app every few minutes)
app.post('/api/gps/location', authMiddleware, async (req, res) => {
  try {
    const { latitude, longitude, accuracy, speed, heading, altitude, batteryLevel, address } = req.body;

    const location = await prisma.salesmanLocation.create({
      data: {
        userId: req.user.id,
        latitude,
        longitude,
        accuracy,
        speed,
        heading,
        altitude,
        batteryLevel,
        address
      }
    });

    // Update daily route summary
    const nowLoc = new Date();
    const todayLocStr = `${nowLoc.getFullYear()}-${String(nowLoc.getMonth() + 1).padStart(2, '0')}-${String(nowLoc.getDate()).padStart(2, '0')}`;
    const todayLoc = new Date(todayLocStr + 'T00:00:00.000Z');
    const nextDayLoc = new Date(todayLoc);
    nextDayLoc.setUTCDate(nextDayLoc.getUTCDate() + 1);

    try {
      // Fetch previous GPS location from today to calculate distance
      const previousLocation = await prisma.salesmanLocation.findFirst({
        where: {
          userId: req.user.id,
          timestamp: { gte: todayLoc, lt: nextDayLoc },
          id: { not: location.id }
        },
        orderBy: { timestamp: 'desc' }
      });

      let distanceIncrement = 0;
      if (previousLocation) {
        const distMeters = calculateDistance(
          previousLocation.latitude, previousLocation.longitude,
          latitude, longitude
        );
        // Filter GPS drift: only count if between 10m and 500m
        if (distMeters >= 10 && distMeters <= 500) {
          distanceIncrement = distMeters / 1000; // convert to km
        }
      }

      const existingSummary = await prisma.dailyRouteSummary.findFirst({
        where: { userId: req.user.id, date: { gte: todayLoc, lt: nextDayLoc } }
      });

      if (existingSummary) {
        await prisma.dailyRouteSummary.update({
          where: { id: existingSummary.id },
          data: {
            endTime: new Date(),
            ...(distanceIncrement > 0 ? { totalDistanceKm: { increment: distanceIncrement } } : {})
          }
        });
      } else {
        await prisma.dailyRouteSummary.create({
          data: { userId: req.user.id, date: todayLoc, startTime: new Date(), totalDistanceKm: distanceIncrement }
        });
      }
    } catch (e) {
      console.error('Summary update error:', e.message);
    }

    res.json(location);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get salesman's location history for a date
app.get('/api/gps/history/:userId', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { date } = req.query;

    // Only allow permitted roles or self to view
    if (!canAccessOwnOrPermitted(req.user, userId, 'routeTracking', 'view')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const targetDate = date ? new Date(date) : new Date();
    const startOfDay = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate());
    const endOfDay = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate() + 1);

    const locations = await prisma.salesmanLocation.findMany({
      where: {
        userId,
        timestamp: { gte: startOfDay, lt: endOfDay }
      },
      orderBy: { timestamp: 'asc' }
    });

    res.json(locations);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get all salesmen's current locations (Admin dashboard)
app.get('/api/gps/live-tracking', authMiddleware, requirePermission('routeTracking', 'view'), async (req, res) => {
  try {
    // Route Tracking shows everyone the viewer's Data Scope allows, not just
    // field staff — an admin or branch/team manager who granted location
    // access (prompted at login) should show up too, alongside their team.
    const trackingWhere = await applyDataScope({}, req.user, { ownerField: 'id', branchField: 'branchId' });
    const salesmen = await prisma.user.findMany({
      where: trackingWhere,
      select: { id: true, name: true, phone: true, employeeCode: true, branch: true }
    });

    const liveData = [];
    for (const sm of salesmen) {
      const lastLocation = await prisma.salesmanLocation.findFirst({
        where: { userId: sm.id },
        orderBy: { timestamp: 'desc' }
      });

      // Get today's summary
      const nowT = new Date();
      const todayTStr = `${nowT.getFullYear()}-${String(nowT.getMonth() + 1).padStart(2, '0')}-${String(nowT.getDate()).padStart(2, '0')}`;
      const todayT = new Date(todayTStr + 'T00:00:00.000Z');
      const nextDayT = new Date(todayT);
      nextDayT.setUTCDate(nextDayT.getUTCDate() + 1);

      const summary = await prisma.dailyRouteSummary.findFirst({
        where: { userId: sm.id, date: { gte: todayT, lt: nextDayT } }
      });

      // Get today's visits count
      const visitsCount = await prisma.customerVisit.count({
        where: { userId: sm.id, visitDate: { gte: todayT, lt: nextDayT } }
      });

      // Calculate total hours
      let totalHours = 0;
      if (summary?.startTime) {
        const start = new Date(summary.startTime);
        const end = summary.endTime ? new Date(summary.endTime) : new Date();
        totalHours = (end - start) / (1000 * 60 * 60);
      }

      liveData.push({
        salesman: sm,
        lastLocation,
        lastSeen: lastLocation?.timestamp || null,
        isOnline: lastLocation && (new Date() - new Date(lastLocation.timestamp)) < 15 * 60 * 1000, // Active in last 15 mins
        todayStats: {
          customersVisited: visitsCount,
          distanceKm: summary?.totalDistanceKm || 0,
          startTime: summary?.startTime,
          endTime: summary?.endTime,
          totalHours: Math.round(totalHours * 100) / 100,
          productiveHours: Math.round((summary?.productiveHours || 0) * 100) / 100
        }
      });
    }

    res.json(liveData);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Customer Visit - Check In
app.post('/api/gps/visit/check-in', authMiddleware, async (req, res) => {
  try {
    const { customerId, customerName, latitude, longitude, address, photo, visitPurpose } = req.body;

    // Validate required fields
    if (!latitude || !longitude) {
      return res.status(400).json({ error: 'Location coordinates are required' });
    }

    // Use date string to avoid timezone issues with MySQL DATE type
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const today = new Date(todayStr + 'T00:00:00.000Z');

    // Ensure customerId is null if empty string
    const validCustomerId = customerId && customerId.trim() !== '' ? customerId : null;

    // Calculate distance from customer's registered location if exists
    let distanceFromCustomer = null;
    if (validCustomerId) {
      const customerLoc = await prisma.customerLocation.findUnique({
        where: { customerId: validCustomerId }
      });
      if (customerLoc) {
        distanceFromCustomer = calculateDistance(latitude, longitude, customerLoc.latitude, customerLoc.longitude);
      }
    }

    const visit = await prisma.customerVisit.create({
      data: {
        userId: req.user.id,
        customerId: validCustomerId,
        customerName: customerName || null,
        checkInTime: new Date(),
        checkInLat: parseFloat(latitude),
        checkInLng: parseFloat(longitude),
        checkInAddress: address || null,
        checkInPhoto: photo || null,
        visitPurpose: visitPurpose || null,
        distanceFromCustomer,
        visitDate: today
      },
      include: { customer: true }
    });

    // Update daily summary - handle upsert manually due to composite key
    try {
      // Use date range for finding existing summary
      const nextDay = new Date(today);
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);

      const existingSummary = await prisma.dailyRouteSummary.findFirst({
        where: {
          userId: req.user.id,
          date: {
            gte: today,
            lt: nextDay
          }
        }
      });

      if (existingSummary) {
        await prisma.dailyRouteSummary.update({
          where: { id: existingSummary.id },
          data: { totalCustomersVisited: { increment: 1 } }
        });
      } else {
        await prisma.dailyRouteSummary.create({
          data: { userId: req.user.id, date: today, totalCustomersVisited: 1 }
        });
      }
    } catch (summaryError) {
      console.error('Summary update error (non-critical):', summaryError.message);
    }

    res.json(visit);
  } catch (error) {
    console.error('Check-in error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Customer Visit - Check Out
app.put('/api/gps/visit/:visitId/check-out', authMiddleware, async (req, res) => {
  try {
    const { visitId } = req.params;
    const { latitude, longitude, address, outcome, notes, orderId, saleId, amountCollected } = req.body;

    const visit = await prisma.customerVisit.findUnique({ where: { id: visitId } });
    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    // Calculate duration
    const checkOutTime = new Date();
    const durationMinutes = Math.round((checkOutTime - new Date(visit.checkInTime)) / (1000 * 60));

    const updatedVisit = await prisma.customerVisit.update({
      where: { id: visitId },
      data: {
        checkOutTime,
        checkOutLat: latitude,
        checkOutLng: longitude,
        checkOutAddress: address,
        durationMinutes,
        outcome,
        notes,
        orderId,
        saleId,
        amountCollected
      },
      include: { customer: true }
    });

    // Update daily summary with collection and productive hours
    const nowCO = new Date();
    const todayCOStr = `${nowCO.getFullYear()}-${String(nowCO.getMonth() + 1).padStart(2, '0')}-${String(nowCO.getDate()).padStart(2, '0')}`;
    const todayCO = new Date(todayCOStr + 'T00:00:00.000Z');
    const nextDayCO = new Date(todayCO);
    nextDayCO.setUTCDate(nextDayCO.getUTCDate() + 1);
    const smry = await prisma.dailyRouteSummary.findFirst({
      where: { userId: req.user.id, date: { gte: todayCO, lt: nextDayCO } }
    });
    if (smry) {
      const updateData = {
        endTime: new Date(),
        productiveHours: { increment: durationMinutes / 60 },
        ...(amountCollected > 0 ? { totalAmountCollected: { increment: amountCollected } } : {})
      };
      await prisma.dailyRouteSummary.update({
        where: { id: smry.id },
        data: updateData
      });
    }

    if (outcome === 'order_placed') {
      const nowOrd = new Date();
      const todayOrdStr = `${nowOrd.getFullYear()}-${String(nowOrd.getMonth() + 1).padStart(2, '0')}-${String(nowOrd.getDate()).padStart(2, '0')}`;
      const todayOrd = new Date(todayOrdStr + 'T00:00:00.000Z');
      const nextDayOrd = new Date(todayOrd);
      nextDayOrd.setUTCDate(nextDayOrd.getUTCDate() + 1);
      const smryOrd = await prisma.dailyRouteSummary.findFirst({
        where: { userId: req.user.id, date: { gte: todayOrd, lt: nextDayOrd } }
      });
      if (smryOrd) {
        await prisma.dailyRouteSummary.update({
          where: { id: smryOrd.id },
          data: { totalOrdersTaken: { increment: 1 } }
        });
      }
    }

    res.json(updatedVisit);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get salesman's visits for a day
app.get('/api/gps/visits/:userId', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { date } = req.query;

    if (!canAccessOwnOrPermitted(req.user, userId, 'routeTracking', 'view')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Parse date string to avoid timezone issues
    let targetDateStr;
    if (date) {
      // date comes in format 'yyyy-MM-dd'
      targetDateStr = date;
    } else {
      const now = new Date();
      targetDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    }

    // Create date object from string in UTC to match stored format
    const targetDate = new Date(targetDateStr + 'T00:00:00.000Z');

    // Query using date range to handle any timezone edge cases
    const nextDay = new Date(targetDate);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);

    const visits = await prisma.customerVisit.findMany({
      where: {
        userId,
        visitDate: {
          gte: targetDate,
          lt: nextDay
        }
      },
      include: { customer: true },
      orderBy: { checkInTime: 'asc' }
    });

    res.json(visits);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get daily route summary
app.get('/api/gps/summary/:userId', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;
    const { startDate, endDate } = req.query;

    if (!canAccessOwnOrPermitted(req.user, userId, 'routeTracking', 'view')) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const where = { userId };
    if (startDate && endDate) {
      // Parse dates properly to handle timezone
      const start = new Date(startDate + 'T00:00:00.000Z');
      const end = new Date(endDate + 'T00:00:00.000Z');
      end.setUTCDate(end.getUTCDate() + 1); // Include the end date
      where.date = { gte: start, lt: end };
    }

    const summaries = await prisma.dailyRouteSummary.findMany({
      where,
      orderBy: { date: 'desc' }
    });

    res.json(summaries);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Save/Update customer location for geofencing
app.post('/api/gps/customer-location', authMiddleware, async (req, res) => {
  try {
    const { customerId, latitude, longitude, address, geofenceRadius } = req.body;

    const location = await prisma.customerLocation.upsert({
      where: { customerId },
      create: { customerId, latitude, longitude, address, geofenceRadius: geofenceRadius || 100 },
      update: { latitude, longitude, address, geofenceRadius: geofenceRadius || 100 }
    });

    res.json(location);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get customer location
app.get('/api/gps/customer-location/:customerId', authMiddleware, async (req, res) => {
  try {
    const location = await prisma.customerLocation.findUnique({
      where: { customerId: req.params.customerId },
      include: { customer: true }
    });
    res.json(location);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Get all customer locations for map
app.get('/api/gps/customer-locations', authMiddleware, async (req, res) => {
  try {
    const locations = await prisma.customerLocation.findMany({
      include: { customer: { select: { id: true, name: true, phone: true, address: true } } }
    });
    res.json(locations);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Update distance traveled (called when significant movement detected)
app.post('/api/gps/update-distance', authMiddleware, async (req, res) => {
  try {
    const { distanceKm } = req.body;
    const nowD = new Date();
    const todayDStr = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;
    const todayD = new Date(todayDStr + 'T00:00:00.000Z');
    const nextDayD = new Date(todayD);
    nextDayD.setUTCDate(nextDayD.getUTCDate() + 1);

    const existingSummary = await prisma.dailyRouteSummary.findFirst({
      where: { userId: req.user.id, date: { gte: todayD, lt: nextDayD } }
    });

    if (existingSummary) {
      await prisma.dailyRouteSummary.update({
        where: { id: existingSummary.id },
        data: { totalDistanceKm: { increment: distanceKm } }
      });
    } else {
      await prisma.dailyRouteSummary.create({
        data: { userId: req.user.id, date: todayD, totalDistanceKm: distanceKm }
      });
    }

    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ==================== DEALER APPLICATIONS ====================

// Get all dealer applications (role-based access)
// Self-service endpoint: viewing your OWN dealer applications needs no
// permission — same treatment as "My Orders" — so a salesman can always see
// what they've submitted. Seeing other employees'/the team's/everyone's
// applications still requires the dealerApplication.view permission, and
// only then does the role's Data Scope (own_team/own_branch/all) decide how
// much further that extends.
app.get('/api/dealer-applications', authMiddleware, async (req, res) => {
  try {
    const { status } = req.query;
    const where = {};
    const canViewBeyondSelf = !!req.user.roleRef?.permissions?.dealerApplication?.view;
    const scope = req.user.roleRef?.dataScope ?? 'own_records';

    if (!canViewBeyondSelf) {
      where.userId = req.user.id;
    } else if (scope === 'all') {
      // Admin sees all
    } else if (scope === 'own_branch') {
      const managedBranchId = await getManagedBranchId(req.user.id);
      if (managedBranchId) {
        const branchUserIds = await getBranchUserIds(managedBranchId);
        where.userId = { in: branchUserIds };
      } else {
        where.userId = req.user.id;
      }
    } else if (scope === 'own_team') {
      where.userId = { in: await getTeamUserIds(req.user.id) };
    } else {
      where.userId = req.user.id;
    }

    if (status) {
      where.status = status;
    }

    const applications = await prisma.dealerApplication.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(applications);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get dealer application by ID
// Self-service: a user can always fetch their own application by id, no
// permission needed, matching the list endpoint above.
app.get('/api/dealer-applications/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const application = await prisma.dealerApplication.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      }
    });

    if (!application) {
      return res.status(404).json({ error: 'Dealer application not found' });
    }

    if (application.userId !== req.user.id) {
      const canViewBeyondSelf = !!req.user.roleRef?.permissions?.dealerApplication?.view;
      const dealerAppScope = req.user.roleRef?.dataScope ?? 'own_records';
      const allowed = canViewBeyondSelf && (
        dealerAppScope === 'all' ||
        (dealerAppScope === 'own_team' && (await getTeamUserIds(req.user.id)).includes(application.userId))
      );
      if (!allowed) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }

    res.json(application);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create dealer application (any authenticated user)
app.post('/api/dealer-applications', authMiddleware, async (req, res) => {
  try {
    const data = req.body;

    const application = await prisma.dealerApplication.create({
      data: {
        userId: req.user.id,
        firmName: data.firmName,
        fullAddress: data.fullAddress,
        firmType: data.firmType,
        mobile: data.mobile,
        telephone: data.telephone,
        email: data.email,
        partner1Name: data.partner1Name,
        partner1Address: data.partner1Address,
        partner2Name: data.partner2Name,
        partner2Address: data.partner2Address,
        partner3Name: data.partner3Name,
        partner3Address: data.partner3Address,
        residenceAddress: data.residenceAddress,
        pan: data.pan,
        gst: data.gst,
        license: data.license,
        udyam: data.udyam,
        validity: data.validity,
        businessNature: data.businessNature,
        turnoverWholesaler: data.turnoverWholesaler,
        turnoverRetailer: data.turnoverRetailer,
        establishmentDate: data.establishmentDate,
        bankName: data.bankName,
        accountNo: data.accountNo,
        branch: data.branch,
        ifsc: data.ifsc,
        company1Name: data.company1Name,
        company1Product: data.company1Product,
        company1Turnover: data.company1Turnover,
        company2Name: data.company2Name,
        company2Product: data.company2Product,
        company2Turnover: data.company2Turnover,
        company3Name: data.company3Name,
        company3Product: data.company3Product,
        company3Turnover: data.company3Turnover,
        chequeNo1: data.chequeNo1,
        chequeNo2: data.chequeNo2,
        chequeNo3: data.chequeNo3,
        bankNameSecurity: data.bankNameSecurity,
        securityAmount: data.securityAmount,
        rtgsDetails: data.rtgsDetails,
        dealerPlace: data.dealerPlace,
        dealerDate: data.dealerDate,
        remark: data.remark,
        photo: data.photo,
        stamp: data.stamp,
        cheque: data.cheque,
        signature: data.signature,
        tsoSignature: data.tsoSignature,
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      }
    });

    createAuditLog(req.user.id, 'CREATE', 'DealerApplication', application.id, null, { firmName: data.firmName }, req.ip);

    res.status(201).json(application);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update dealer application (only pending, by owner)
app.put('/api/dealer-applications/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body;

    const existing = await prisma.dealerApplication.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Dealer application not found' });
    }

    if (!canAccessOwnOrPermitted(req.user, existing.userId, 'dealerApplication', 'edit')) {
      return res.status(403).json({ error: 'Cannot edit other user\'s application' });
    }

    if (existing.status === 'approved') {
      return res.status(403).json({ error: 'Cannot edit approved application' });
    }

    // If editing a rejected application, reset it to pending for re-review
    // and clear the prior rejection metadata.
    const resetRejection = existing.status === 'rejected'
      ? { status: 'pending', rejectionReason: null, approvedBy: null, approvedAt: null }
      : {};

    const application = await prisma.dealerApplication.update({
      where: { id },
      data: {
        ...resetRejection,
        firmName: data.firmName,
        fullAddress: data.fullAddress,
        firmType: data.firmType,
        mobile: data.mobile,
        telephone: data.telephone,
        email: data.email,
        partner1Name: data.partner1Name,
        partner1Address: data.partner1Address,
        partner2Name: data.partner2Name,
        partner2Address: data.partner2Address,
        partner3Name: data.partner3Name,
        partner3Address: data.partner3Address,
        residenceAddress: data.residenceAddress,
        pan: data.pan,
        gst: data.gst,
        license: data.license,
        udyam: data.udyam,
        validity: data.validity,
        businessNature: data.businessNature,
        turnoverWholesaler: data.turnoverWholesaler,
        turnoverRetailer: data.turnoverRetailer,
        establishmentDate: data.establishmentDate,
        bankName: data.bankName,
        accountNo: data.accountNo,
        branch: data.branch,
        ifsc: data.ifsc,
        company1Name: data.company1Name,
        company1Product: data.company1Product,
        company1Turnover: data.company1Turnover,
        company2Name: data.company2Name,
        company2Product: data.company2Product,
        company2Turnover: data.company2Turnover,
        company3Name: data.company3Name,
        company3Product: data.company3Product,
        company3Turnover: data.company3Turnover,
        chequeNo1: data.chequeNo1,
        chequeNo2: data.chequeNo2,
        chequeNo3: data.chequeNo3,
        bankNameSecurity: data.bankNameSecurity,
        securityAmount: data.securityAmount,
        rtgsDetails: data.rtgsDetails,
        dealerPlace: data.dealerPlace,
        dealerDate: data.dealerDate,
        remark: data.remark,
        photo: data.photo,
        stamp: data.stamp,
        cheque: data.cheque,
        signature: data.signature,
        tsoSignature: data.tsoSignature,
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      }
    });

    res.json(application);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete dealer application (pending by owner, or admin)
app.delete('/api/dealer-applications/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.dealerApplication.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Dealer application not found' });
    }

    if (!canAccessOwnOrPermitted(req.user, existing.userId, 'dealerApplication', 'delete')) {
      return res.status(403).json({ error: 'Cannot delete other user\'s application' });
    }

    if (existing.status !== 'pending' && !req.user.roleRef?.permissions?.dealerApplication?.delete) {
      return res.status(403).json({ error: 'Cannot delete approved/rejected application' });
    }

    await prisma.dealerApplication.delete({ where: { id } });
    res.json({ message: 'Dealer application deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve dealer application
app.put('/api/dealer-applications/:id/approve', authMiddleware, requirePermission('dealerApplication', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;

    const application = await prisma.dealerApplication.update({
      where: { id },
      data: {
        status: 'approved',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      }
    });

    // Upsert dealer as a Customer so bill creation can auto-fill from this record.
    // Keyed by mobile (Customer.phone is unique). Skip if mobile is missing.
    if (application.mobile && String(application.mobile).trim().length > 0) {
      try {
        const phone = String(application.mobile).trim();
        const customerData = {
          name: application.firmName || phone,
          email: application.email || null,
          address: application.fullAddress || null,
          gstin: application.gst || null,
          pan: application.pan || null,
        };
        await prisma.customer.upsert({
          where: { phone },
          update: customerData,
          // Belongs to the salesman who submitted the dealer application.
          create: { phone, ...customerData, createdBy: application.userId },
        });
      } catch (upsertErr) {
        console.error('Dealer->Customer upsert failed:', upsertErr.message);
      }
    }

    createAuditLog(req.user.id, 'APPROVE', 'DealerApplication', id, null, { firmName: application.firmName }, req.ip);

    res.json(application);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reject dealer application
app.put('/api/dealer-applications/:id/reject', authMiddleware, requirePermission('dealerApplication', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;

    const application = await prisma.dealerApplication.update({
      where: { id },
      data: {
        status: 'rejected',
        rejectionReason: rejectionReason || 'No reason provided',
        approvedBy: req.user.id,
        approvedAt: new Date()
      },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      }
    });

    createAuditLog(req.user.id, 'REJECT', 'DealerApplication', id, null, { firmName: application.firmName, reason: rejectionReason }, req.ip);

    res.json(application);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reassign a dealer application to a different (active) employee — for when
// the salesman who submitted it leaves the company, so their clients don't
// become stuck (the form can't be resubmitted for the same client) and stay
// reachable by whoever picks up that relationship next.
app.put('/api/dealer-applications/:id/reassign', authMiddleware, requirePermission('dealerApplication', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { newUserId } = req.body;

    if (!newUserId) {
      return res.status(400).json({ error: 'newUserId is required' });
    }

    const existing = await prisma.dealerApplication.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Dealer application not found' });
    }

    const newOwner = await prisma.user.findUnique({ where: { id: newUserId } });
    if (!newOwner || !newOwner.isActive) {
      return res.status(400).json({ error: 'New owner must be an existing, active employee' });
    }

    const application = await prisma.dealerApplication.update({
      where: { id },
      data: { userId: newUserId },
      include: {
        user: { select: { id: true, name: true, email: true, employeeCode: true, branchId: true } }
      }
    });

    createAuditLog(req.user.id, 'REASSIGN', 'DealerApplication', id, { userId: existing.userId }, { userId: newUserId, firmName: application.firmName }, req.ip);

    res.json(application);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Helper function to calculate distance between two GPS points (Haversine formula)
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth's radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c * 1000; // Return distance in meters
}

// ==================== CHAT ROUTES ====================
// Immutable messaging: send + read only. No edit, no delete.

// Chat is not part of the gated module system (open to any authenticated user),
// but broadcast channels still need an "admin-ish" distinction. Dynamic roles
// have no fixed name list to check anymore, so use dataScope as the proxy:
// anything broader than 'own_records' (i.e. not a plain individual-contributor
// role) is treated as broadcast-privileged, mirroring the old
// stock_manager/account_manager/branch_manager set.
function canBroadcastChat(user) {
  return (user.roleRef?.dataScope ?? 'own_records') !== 'own_records';
}

// List users available to start a chat with (everyone else, active users)
app.get('/api/chat/users', authMiddleware, requirePermission('chat', 'view'), async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      where: { id: { not: req.user.id } },
      select: { id: true, name: true, email: true, role: true, branchId: true, employeeCode: true, profilePhoto: true },
      orderBy: { name: 'asc' },
    });
    res.json(users);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// List my conversations (direct + group I'm in + all broadcasts)
app.get('/api/chat/conversations', authMiddleware, requirePermission('chat', 'view'), async (req, res) => {
  try {
    const conversations = await prisma.conversation.findMany({
      where: {
        OR: [
          { participants: { some: { userId: req.user.id } } },
          { type: 'broadcast' },
        ],
      },
      include: {
        participants: {
          include: {
            user: { select: { id: true, name: true, email: true, role: true, profilePhoto: true } },
          },
        },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { sender: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    // Compute unread count per conversation for the current user
    const result = await Promise.all(conversations.map(async c => {
      const me = c.participants.find(p => p.userId === req.user.id);
      const lastReadAt = me?.lastReadAt || new Date(0);
      const unreadCount = await prisma.chatMessage.count({
        where: {
          conversationId: c.id,
          createdAt: { gt: lastReadAt },
          senderId: { not: req.user.id },
        },
      });
      return { ...c, unreadCount };
    }));

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create a conversation (direct / group / broadcast)
app.post('/api/chat/conversations', authMiddleware, requirePermission('chat', 'create'), async (req, res) => {
  try {
    const { type, name, participantIds } = req.body;

    if (!['direct', 'group', 'broadcast'].includes(type)) {
      return res.status(400).json({ error: 'Invalid conversation type' });
    }

    if (type === 'broadcast' && !canBroadcastChat(req.user)) {
      return res.status(403).json({ error: 'Only managers/admins can create broadcast channels' });
    }

    if (type === 'direct') {
      if (!Array.isArray(participantIds) || participantIds.length !== 1) {
        return res.status(400).json({ error: 'Direct chat needs exactly one other participant' });
      }
      const otherId = participantIds[0];
      if (otherId === req.user.id) {
        return res.status(400).json({ error: 'Cannot start a direct chat with yourself' });
      }
      // Return existing direct chat if one already exists
      const existing = await prisma.conversation.findFirst({
        where: {
          type: 'direct',
          AND: [
            { participants: { some: { userId: req.user.id } } },
            { participants: { some: { userId: otherId } } },
          ],
        },
        include: { participants: { include: { user: { select: { id: true, name: true, email: true, role: true, profilePhoto: true } } } } },
      });
      if (existing) return res.json(existing);

      const created = await prisma.conversation.create({
        data: {
          type: 'direct',
          createdById: req.user.id,
          participants: { create: [{ userId: req.user.id }, { userId: otherId }] },
        },
        include: { participants: { include: { user: { select: { id: true, name: true, email: true, role: true, profilePhoto: true } } } } },
      });
      return res.status(201).json(created);
    }

    if (type === 'group') {
      if (!name || !name.trim()) return res.status(400).json({ error: 'Group name is required' });
      if (!Array.isArray(participantIds) || participantIds.length < 1) {
        return res.status(400).json({ error: 'Group needs at least one other participant' });
      }
      const unique = Array.from(new Set([req.user.id, ...participantIds]));
      const created = await prisma.conversation.create({
        data: {
          type: 'group',
          name: name.trim(),
          createdById: req.user.id,
          participants: { create: unique.map(userId => ({ userId })) },
        },
        include: { participants: { include: { user: { select: { id: true, name: true, email: true, role: true, profilePhoto: true } } } } },
      });
      return res.status(201).json(created);
    }

    // broadcast: everyone is implicitly a reader; no participant list needed
    if (!name || !name.trim()) return res.status(400).json({ error: 'Broadcast channel name is required' });
    const created = await prisma.conversation.create({
      data: {
        type: 'broadcast',
        name: name.trim(),
        createdById: req.user.id,
      },
      include: { participants: { include: { user: { select: { id: true, name: true, email: true, role: true, profilePhoto: true } } } } },
    });
    res.status(201).json(created);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Helper: check if the current user may access a conversation
async function userCanAccessConversation(userId, conversation) {
  if (!conversation) return false;
  if (conversation.type === 'broadcast') return true;
  return conversation.participants.some(p => p.userId === userId);
}

// List messages in a conversation (paginated; oldest-first within page)
app.get('/api/chat/conversations/:id/messages', authMiddleware, requirePermission('chat', 'view'), async (req, res) => {
  try {
    const { id } = req.params;
    const { before, limit } = req.query;
    const take = Math.min(parseInt(String(limit || '50'), 10) || 50, 100);

    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: { participants: true },
    });
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    const allowed = await userCanAccessConversation(req.user.id, conversation);
    if (!allowed) return res.status(403).json({ error: 'Access denied' });

    const where = { conversationId: id };
    if (before) where.createdAt = { lt: new Date(String(before)) };

    const messages = await prisma.chatMessage.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      include: { sender: { select: { id: true, name: true, role: true, profilePhoto: true } } },
    });

    res.json(messages.reverse());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Send a message
app.post('/api/chat/conversations/:id/messages', authMiddleware, requirePermission('chat', 'create'), async (req, res) => {
  try {
    const { id } = req.params;
    const { content } = req.body;

    if (!content || !String(content).trim()) {
      return res.status(400).json({ error: 'Message content is required' });
    }

    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: { participants: true },
    });
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    // Broadcast: only admins/managers may post
    if (conversation.type === 'broadcast' && !canBroadcastChat(req.user)) {
      return res.status(403).json({ error: 'Only managers/admins can post to broadcast channels' });
    }
    if (conversation.type !== 'broadcast') {
      const allowed = conversation.participants.some(p => p.userId === req.user.id);
      if (!allowed) return res.status(403).json({ error: 'Access denied' });
    }

    const [message] = await prisma.$transaction([
      prisma.chatMessage.create({
        data: { conversationId: id, senderId: req.user.id, content: String(content).trim() },
        include: { sender: { select: { id: true, name: true, role: true, profilePhoto: true } } },
      }),
      prisma.conversation.update({
        where: { id },
        data: { lastMessageAt: new Date() },
      }),
    ]);

    res.status(201).json(message);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Mark my participant record as read up to now
app.post('/api/chat/conversations/:id/read', authMiddleware, requirePermission('chat', 'view'), async (req, res) => {
  try {
    const { id } = req.params;

    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: { participants: true },
    });
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    // For broadcasts, lazily create a participant row so we can track last-read
    const participant = conversation.participants.find(p => p.userId === req.user.id);
    if (participant) {
      await prisma.conversationParticipant.update({
        where: { id: participant.id },
        data: { lastReadAt: new Date() },
      });
    } else if (conversation.type === 'broadcast') {
      await prisma.conversationParticipant.create({
        data: { conversationId: id, userId: req.user.id, lastReadAt: new Date() },
      });
    } else {
      return res.status(403).json({ error: 'Access denied' });
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Start server only when run directly (not when imported by tests)
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });

  // Graceful shutdown
  process.on('SIGINT', async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

// Exported for tests (supertest mounts `app`; helpers tested in isolation)
module.exports = { app, prisma, generateNextDocNumber };
