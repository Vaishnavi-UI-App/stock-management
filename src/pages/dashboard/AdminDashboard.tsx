import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  IndianRupee, Wallet, Landmark, PiggyBank, MessageCircle, Search, Bell,
  Clock, Navigation, Receipt, BarChart3, Plus, ShoppingCart, ShoppingBag,
  ArrowDownToLine, ArrowUpFromLine,
} from 'lucide-react';
import { useStore } from '../../store/useStore';
import { dashboardApi, type AdminDashboardSummary } from '../../services/api';
import { format } from 'date-fns';
import './Dashboard.css';

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good Morning';
  if (hour < 17) return 'Good Afternoon';
  return 'Good Evening';
}

const PAYMENT_STATUS: Record<string, { label: string; bg: string; color: string }> = {
  unpaid: { label: 'Unpaid', bg: '#ffebee', color: '#c62828' },
  partial: { label: 'Partial', bg: '#fff3e0', color: '#e65100' },
  paid: { label: 'Paid', bg: '#e8f5e9', color: '#2e7d32' },
};

function sendPaymentReminder(phone: string, name: string, due: number) {
  let cleanPhone = phone.replace(/\D/g, '');
  if (cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
  const message = `Hello ${name},\n\nThis is a reminder that ₹${due.toLocaleString()} is pending on your account. Please clear the dues at your earliest convenience.\n\nThank you!`;
  window.open(`https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`, '_blank');
}

// Quick-create options for the mobile "+" FAB — same idea as myBillBook's
// "+" menu: one tap surfaces every record type you might create, regardless
// of what's already on the sticky bar either side of it.
const QUICK_CREATE_ITEMS = [
  { label: 'Sale Invoice', icon: ShoppingCart, path: '/create-bill', color: '#16a34a' },
  { label: 'Purchase', icon: ShoppingBag, path: '/purchases', color: '#e65100' },
  { label: 'Payment In', icon: ArrowDownToLine, path: '/accounts?tab=paymentReceived', color: '#2563eb' },
  { label: 'Payment Out', icon: ArrowUpFromLine, path: '/accounts?tab=paymentOut', color: '#7c3aed' },
  { label: 'Expense', icon: Receipt, path: '/expenditures', color: '#c62828' },
];

export function AdminDashboard() {
  const { currentUser } = useStore();
  const navigate = useNavigate();
  const [data, setData] = useState<AdminDashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [showQuickCreate, setShowQuickCreate] = useState(false);

  useEffect(() => {
    dashboardApi.getAdminSummary()
      .then(setData)
      .catch(err => console.error('Failed to load admin dashboard:', err))
      .finally(() => setLoading(false));
  }, []);

  if (loading || !data) {
    return (
      <div className="dashboard">
        <div className="page-header"><h1>{getGreeting()}, {currentUser?.name}!</h1></div>
        <div className="empty-state"><p>{loading ? 'Loading dashboard...' : "Couldn't load the dashboard. Try refreshing."}</p></div>
      </div>
    );
  }

  const { summary } = data;
  const maxMonthAmount = Math.max(1, ...data.monthlyChart.map(m => m.amount));
  const outOfStockBits = [
    summary.toCollect > 0 ? `₹${summary.toCollect.toLocaleString()} to collect from ${summary.customersOwingCount} customer${summary.customersOwingCount === 1 ? '' : 's'}` : null,
    data.outOfStock.count > 0 ? `${data.outOfStock.count} product${data.outOfStock.count === 1 ? '' : 's'} out of stock` : null,
    data.monthSalesTotal === 0 ? `no sales yet in ${data.monthLabel}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="dashboard">
      <div className="page-header ad-header">
        <div className="ad-header-text">
          <p className="ad-date">{format(new Date(), 'EEEE, dd MMMM yyyy')} · {data.fyLabel}</p>
          <h1>{getGreeting()}, {currentUser?.name}</h1>
          {outOfStockBits && <p className="ad-subtitle">{outOfStockBits}</p>}
        </div>
        <div className="ad-header-icons">
          <button className="ad-icon-btn" onClick={() => navigate('/customer-ledger')} title="Search"><Search size={18} /></button>
          <button className="ad-icon-btn" onClick={() => navigate('/notifications')} title="Notifications"><Bell size={18} /></button>
        </div>
        <div className="sd-header-actions ad-desktop-actions">
          <button className="btn btn-secondary" onClick={() => navigate('/accounts')}>Payment in</button>
          <button className="btn btn-secondary" onClick={() => navigate('/purchases')}>+ Purchase</button>
          <button className="btn btn-primary sd-new-order" onClick={() => navigate('/create-bill')}>+ Sale Invoice</button>
        </div>
      </div>

      <div className="ad-quick-actions">
        <button className="ad-quick-action" onClick={() => navigate('/attendance-management')}>
          <span className="ad-quick-icon" style={{ background: 'rgba(34, 197, 94, 0.12)', color: '#16a34a' }}><Clock size={20} /></span>
          Attendance
        </button>
        <button className="ad-quick-action" onClick={() => navigate('/route-tracking')}>
          <span className="ad-quick-icon" style={{ background: 'rgba(37, 99, 235, 0.12)', color: '#2563eb' }}><Navigation size={20} /></span>
          Route tracking
        </button>
        <button className="ad-quick-action" onClick={() => navigate('/expenditures')}>
          <span className="ad-quick-icon" style={{ background: 'rgba(245, 158, 11, 0.12)', color: '#e65100' }}><Receipt size={20} /></span>
          Expenses
        </button>
        <button className="ad-quick-action" onClick={() => navigate('/reports')}>
          <span className="ad-quick-icon" style={{ background: 'rgba(139, 92, 246, 0.12)', color: '#7c3aed' }}><BarChart3 size={20} /></span>
          Reports
        </button>
      </div>

      <div className="stats-grid">
        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/customer-ledger')}>
          <div className="ad-stat-dot" style={{ background: '#ef4444' }} />
          <div className="stat-card-icon" style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444' }}>
            <Wallet size={24} />
          </div>
          <div className="stat-card-value">₹{summary.toCollect.toLocaleString()}</div>
          <div className="stat-card-label">To collect</div>
          <div className="sd-stat-caption">{summary.customersOwingCount} customer{summary.customersOwingCount === 1 ? '' : 's'} · ₹{summary.advanceHeld.toLocaleString()} advance held</div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/purchases')}>
          <div className="ad-stat-dot" style={{ background: '#ef4444' }} />
          <div className="stat-card-icon" style={{ background: 'rgba(245, 158, 11, 0.1)', color: '#f59e0b' }}>
            <Landmark size={24} />
          </div>
          <div className="stat-card-value">₹{summary.toPay.toLocaleString()}</div>
          <div className="stat-card-label">To pay</div>
          <div className="sd-stat-caption">Unpaid purchase bills{summary.unpaidPurchaseCount ? ` (${summary.unpaidPurchaseCount})` : ''}</div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/accounts')}>
          <div className="stat-card-icon" style={{ background: 'rgba(37, 99, 235, 0.1)', color: '#2563eb' }}>
            <PiggyBank size={24} />
          </div>
          <div className="stat-card-value">₹{summary.netCashPosition.toLocaleString()}</div>
          <div className="stat-card-label">Net cash position (est.)</div>
          <div className="sd-stat-caption">Collections received − supplier payments − expenses</div>
        </button>

        <button type="button" className="stat-card ad-dark-card stat-card-clickable" onClick={() => navigate('/accounts')}>
          <div className="stat-card-icon" style={{ background: 'rgba(255, 255, 255, 0.15)', color: '#fff' }}>
            <IndianRupee size={24} />
          </div>
          <div className="stat-card-value" style={{ color: '#fff' }}>₹{summary.todayCollection.toLocaleString()}</div>
          <div className="stat-card-label" style={{ color: 'rgba(255,255,255,0.75)' }}>Today's collection</div>
          <div className="sd-stat-caption" style={{ color: summary.todayCollection > 0 ? '#86efac' : '#fca5a5' }}>
            {summary.todayCollection > 0 ? 'Payments received today' : 'No payments received today yet'}
          </div>
        </button>
      </div>

      <div className="stats-grid">
        <button type="button" className="stat-card ad-secondary-stat stat-card-clickable" onClick={() => navigate('/all-sales')}>
          <div className="stat-card-label">Sales · {data.monthLabel}</div>
          <div className="stat-card-value">₹{data.monthSalesTotal.toLocaleString()}</div>
          <div className="sd-stat-caption">{data.monthSalesTotal > 0 ? `This month's billing` : 'No invoices yet this month'}</div>
        </button>
        <button type="button" className="stat-card ad-secondary-stat stat-card-clickable" onClick={() => navigate('/purchases')}>
          <div className="stat-card-label">Purchases · {data.monthLabel}</div>
          <div className="stat-card-value">₹{data.monthPurchasesTotal.toLocaleString()}</div>
          <div className="sd-stat-caption">From suppliers</div>
        </button>
        <button type="button" className="stat-card ad-secondary-stat stat-card-clickable" onClick={() => navigate('/expenditures')}>
          <div className="stat-card-label">Expenses · {data.monthLabel}</div>
          <div className="stat-card-value">₹{data.monthExpensesTotal.toLocaleString()}</div>
          <div className="sd-stat-caption">Staff travel + office</div>
        </button>
        <button type="button" className="stat-card ad-secondary-stat stat-card-clickable" onClick={() => navigate('/all-sales')}>
          <div className="stat-card-label">Sales · {data.fyLabel} to date</div>
          <div className="stat-card-value">₹{data.fySalesTotal.toLocaleString()}</div>
          <div className="sd-stat-caption">Since {format(new Date(data.fyStartDate), 'd MMMM yyyy')}</div>
        </button>
      </div>

      <div className="dashboard-grid">
        <div className="card sd-chart-card">
          <div className="card-header">
            <h3>Sales by month</h3>
            <span style={{ fontSize: 11, color: 'var(--gray-400)' }}>₹ in thousands</span>
          </div>
          <div className="sd-bar-chart">
            {data.monthlyChart.map((m, i) => (
              <div className="sd-bar-col" key={i}>
                <span className="ad-bar-amount">{m.amount > 0 ? (m.amount / 1000).toFixed(1) : ''}</span>
                <div className="sd-bar" style={{ height: `${Math.max(4, (m.amount / maxMonthAmount) * 100)}%` }} />
                <span className="sd-bar-label">{m.label}</span>
              </div>
            ))}
          </div>
          {data.lastSale && data.lastSale.daysSince > 3 && (
            <div className="ad-banner">
              No sales since {data.lastSale.daysSince} days. Last invoice: {data.lastSale.customerName}, ₹{data.lastSale.amount.toLocaleString()}.
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Salesmen</h3>
            <button className="sd-link-btn" onClick={() => navigate('/route-tracking')}>Route tracking</button>
          </div>
          {data.topSalesmen.length > 0 ? (
            <div className="ad-salesmen-list">
              {data.topSalesmen.map(s => (
                <div className="ad-salesman-row" key={s.id}>
                  <div className="ad-salesman-avatar">{s.name.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase()}</div>
                  <div className="ad-salesman-info">
                    <span className="sd-visit-name">{s.name}</span>
                    <span className="sd-visit-meta">₹{s.latest5Total.toLocaleString()} in latest 5 invoices</span>
                    <div className="sd-progress-track"><div className="sd-progress-fill" style={{ width: `${s.sharePct}%` }} /></div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state"><p>No salesmen yet.</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Team today</h3>
            <button className="sd-link-btn" onClick={() => navigate('/attendance-management')}>Attendance</button>
          </div>
          <div className="ad-mini-cards" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            <div className="ad-mini-card">
              <strong>{data.teamToday.present}/{data.teamToday.total}</strong>
              <span>Present</span>
            </div>
            <div className="ad-mini-card">
              <strong>{data.teamToday.onRoute}</strong>
              <span>On route</span>
            </div>
            <div className="ad-mini-card">
              <strong>{data.teamToday.toApprove}</strong>
              <span>To approve</span>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Latest sale invoices</h3>
            <button className="sd-link-btn" onClick={() => navigate('/all-sales')}>All sales</button>
          </div>
          {data.latestInvoices.length > 0 ? (
            <>
              <div className="table-container">
                <table className="table">
                  <thead>
                    <tr><th>Customer</th><th>Salesman</th><th>Date</th><th>Amount</th><th>Payment</th></tr>
                  </thead>
                  <tbody>
                    {data.latestInvoices.map(inv => {
                      const s = PAYMENT_STATUS[inv.paymentStatus] || PAYMENT_STATUS.unpaid;
                      return (
                        <tr key={inv.id}>
                          <td>{inv.customerName}</td>
                          <td>{inv.salesmanName}</td>
                          <td>{format(new Date(inv.saleDate), 'dd MMM')}</td>
                          <td>₹{inv.amount.toLocaleString()}</td>
                          <td><span className="sd-pill" style={{ background: s.bg, color: s.color }}>{s.label}</span></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="ad-footnote">Payment status reflects each invoice's own balance.</p>
            </>
          ) : (
            <div className="empty-state"><p>No invoices yet.</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Out of stock {data.outOfStock.count > 0 && <span className="ad-count-badge">{data.outOfStock.count}</span>}</h3>
            <button className="sd-link-btn" onClick={() => navigate('/purchases')}>Create purchase</button>
          </div>
          <p className="ad-footnote" style={{ marginTop: 0, marginBottom: 12 }}>
            Company warehouse · {data.outOfStock.totalWarehouseUnits.toLocaleString()} units across {data.outOfStock.productCount} products
          </p>
          {data.outOfStock.items.length > 0 ? (
            <div className="stock-list">
              {data.outOfStock.items.map(item => (
                <div className="stock-item" key={item.productId}>
                  <div className="stock-info">
                    <span className="stock-name">{item.name}</span>
                    {item.unit && <span className="stock-location">{item.unit}</span>}
                  </div>
                  <div className="stock-qty critical">0 left</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state"><p>All products in stock. 🎉</p></div>
          )}
        </div>
      </div>

      <div className="card mt-4">
        <div className="card-header">
          <h3>Who owes you the most</h3>
          <button className="sd-link-btn" onClick={() => navigate('/customer-ledger')}>Customer ledger</button>
        </div>
        {data.topDebtors.length > 0 ? (
          <div className="ad-debtors-grid">
            {data.topDebtors.map(d => (
              <div className="ad-debtor-card" key={d.id}>
                <span className="sd-visit-name">{d.name}</span>
                <span className="ad-debtor-amount">₹{d.due.toLocaleString()}</span>
                <span className="sd-visit-meta">
                  {d.lastBillDate ? `Last bill ${format(new Date(d.lastBillDate), 'dd MMM')} · ${d.daysSince}d` : 'No bills yet'}
                </span>
                <button className="btn btn-sm btn-secondary ad-reminder-btn" onClick={() => sendPaymentReminder(d.phone, d.name, d.due)}>
                  <MessageCircle size={14} /> Send reminder
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-state"><p>No outstanding dues. 🎉</p></div>
        )}
      </div>

      {/* Mobile-only sticky action bar — desktop uses the header buttons instead */}
      <div className="ad-mobile-action-bar">
        <button className="btn btn-secondary" onClick={() => navigate('/accounts?tab=paymentReceived')}>↓ Payment in</button>
        <div className="ad-fab-wrap">
          {showQuickCreate && (
            <>
              <div className="ad-fab-backdrop" onClick={() => setShowQuickCreate(false)} />
              <div className="ad-fab-menu">
                {QUICK_CREATE_ITEMS.map(item => (
                  <button key={item.label} className="ad-fab-menu-item" onClick={() => { setShowQuickCreate(false); navigate(item.path); }}>
                    <span className="ad-fab-menu-icon" style={{ background: `${item.color}1a`, color: item.color }}><item.icon size={18} /></span>
                    {item.label}
                  </button>
                ))}
              </div>
            </>
          )}
          <button className="ad-fab" onClick={() => setShowQuickCreate(v => !v)} title="Quick create">
            <Plus size={22} style={{ transform: showQuickCreate ? 'rotate(45deg)' : 'none', transition: 'transform 0.2s ease' }} />
          </button>
        </div>
        <button className="btn btn-primary sd-new-order" onClick={() => navigate('/create-bill')}>+ Sale Invoice</button>
      </div>
    </div>
  );
}
