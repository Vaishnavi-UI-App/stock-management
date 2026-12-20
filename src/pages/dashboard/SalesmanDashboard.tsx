import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Target, IndianRupee, Wallet, Package, ShoppingCart, MapPin, ExternalLink,
  Receipt, UserPlus, CalendarCheck, Footprints, Sun, Moon, Sunrise,
} from 'lucide-react';
import { useStore } from '../../store/useStore';
import { dashboardApi, type SalesmanDashboardSummary } from '../../services/api';
import { format } from 'date-fns';
import './Dashboard.css';

function getGreeting(): { text: string; icon: typeof Sun } {
  const hour = new Date().getHours();
  if (hour < 12) return { text: 'Good Morning', icon: Sunrise };
  if (hour < 17) return { text: 'Good Afternoon', icon: Sun };
  return { text: 'Good Evening', icon: Moon };
}

const OUTCOME_LABELS: Record<string, string> = {
  order_placed: 'Order placed',
  payment_collected: 'Payment collected',
  follow_up_needed: 'Follow-up needed',
  not_interested: 'Not interested',
  shop_closed: 'Shop closed',
  customer_not_available: 'Not available',
  other: 'Visited',
};

const ORDER_STATUS_LABELS: Record<string, { label: string; bg: string; color: string }> = {
  pending: { label: 'Pending approval', bg: '#fff3e0', color: '#e65100' },
  approved: { label: 'Dispatched', bg: '#e3f2fd', color: '#1565c0' },
  converted: { label: 'Delivered', bg: '#e8f5e9', color: '#2e7d32' },
  rejected: { label: 'Rejected', bg: '#ffebee', color: '#c62828' },
};

export function SalesmanDashboard() {
  const { currentUser } = useStore();
  const navigate = useNavigate();
  const greeting = getGreeting();
  const [data, setData] = useState<SalesmanDashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    dashboardApi.getSalesmanSummary()
      .then(setData)
      .catch(err => console.error('Failed to load salesman dashboard:', err))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="dashboard">
        <div className="page-header"><h1>{greeting.text}, {currentUser?.name}!</h1></div>
        <div className="empty-state"><p>Loading your dashboard...</p></div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="dashboard">
        <div className="page-header"><h1>{greeting.text}, {currentUser?.name}!</h1></div>
        <div className="empty-state"><p>Couldn't load your dashboard. Try refreshing.</p></div>
      </div>
    );
  }

  const pctAchieved = data.target ? Math.min(100, Math.round((data.monthAchieved / data.target) * 100)) : null;
  const maxWeekAmount = Math.max(1, ...data.salesChart.weeks.map(w => w.amount), data.salesChart.neededPerWeek || 0);

  return (
    <div className="dashboard">
      <div className="page-header sd-header">
        <div>
          <p className="sd-date">{format(new Date(), 'EEEE, dd MMMM yyyy')}</p>
          <h1>{greeting.text}, {currentUser?.name}</h1>
        </div>
        <div className="sd-header-actions">
          <button className="btn btn-secondary" onClick={() => navigate('/expenditures')}>
            <Receipt size={16} /> Add expense
          </button>
          <button className="btn btn-secondary" onClick={() => navigate('/take-product')}>
            <Package size={16} /> Request stock
          </button>
          <button className="btn btn-primary sd-new-order" onClick={() => navigate('/create-bill')}>
            <ShoppingCart size={16} /> New Order
          </button>
        </div>
      </div>

      <div className="stats-grid">
        {data.target ? (
          <button type="button" className="stat-card sd-target-card stat-card-clickable" onClick={() => navigate('/my-sales')}>
            <div className="stat-card-icon" style={{ background: 'rgba(37, 99, 235, 0.1)', color: '#2563eb' }}>
              <Target size={24} />
            </div>
            <div className="stat-card-label">This month's target</div>
            <div className="stat-card-value sd-target-value">
              ₹{data.monthAchieved.toLocaleString()} <span className="sd-target-of">/ ₹{data.target.toLocaleString()}</span>
            </div>
            <div className="sd-progress-track">
              <div className="sd-progress-fill" style={{ width: `${pctAchieved}%` }} />
            </div>
            <div className="sd-progress-caption">{pctAchieved}% achieved · {data.daysLeftInMonth} days left</div>
          </button>
        ) : (
          <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/my-sales')}>
            <div className="stat-card-icon" style={{ background: 'rgba(37, 99, 235, 0.1)', color: '#2563eb' }}>
              <Target size={24} />
            </div>
            <div className="stat-card-value">₹{data.monthAchieved.toLocaleString()}</div>
            <div className="stat-card-label">Sales this month</div>
          </button>
        )}

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/my-sales')}>
          <div className="stat-card-icon" style={{ background: 'rgba(34, 197, 94, 0.1)', color: '#22c55e' }}>
            <IndianRupee size={24} />
          </div>
          <div className="stat-card-value">₹{data.todaySales.amount.toLocaleString()}</div>
          <div className="stat-card-label">Today's sales</div>
          <div className="sd-stat-caption">
            {data.todaySales.vsDailyAvgPct !== null && (
              <span style={{ color: data.todaySales.vsDailyAvgPct >= 0 ? '#22c55e' : '#ef4444' }}>
                {data.todaySales.vsDailyAvgPct >= 0 ? '↑' : '↓'} {Math.abs(data.todaySales.vsDailyAvgPct)}% vs daily average
              </span>
            )}
            <div>{data.todaySales.orderCount} order{data.todaySales.orderCount === 1 ? '' : 's'} booked</div>
          </div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/customer-ledger')}>
          <div className="stat-card-icon" style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444' }}>
            <Wallet size={24} />
          </div>
          <div className="stat-card-value">₹{data.collectionsDue.total.toLocaleString()}</div>
          <div className="stat-card-label">Collections due</div>
          <div className="sd-stat-caption">
            <div>₹{data.collectionsDue.overdue30Plus.toLocaleString()} overdue 30+ days</div>
            <div>From {data.collectionsDue.customerCount} dealer{data.collectionsDue.customerCount === 1 ? '' : 's'}</div>
          </div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/take-product')}>
          <div className="stat-card-icon" style={{ background: 'rgba(139, 92, 246, 0.1)', color: '#8b5cf6' }}>
            <Package size={24} />
          </div>
          <div className="stat-card-value">₹{data.stockWithMe.value.toLocaleString()}</div>
          <div className="stat-card-label">Stock with me</div>
          <div className="sd-stat-caption">
            {data.stockWithMe.lowStockCount > 0 && (
              <div style={{ color: '#ef4444' }}>{data.stockWithMe.lowStockCount} product{data.stockWithMe.lowStockCount === 1 ? '' : 's'} running low</div>
            )}
            <div>{data.stockWithMe.totalUnits} units · {data.stockWithMe.productCount} products</div>
          </div>
        </button>
      </div>

      <div className="dashboard-grid">
        <div className="card sd-chart-card">
          <div className="card-header">
            <h3>Sales this month</h3>
          </div>
          <div className="sd-bar-chart">
            {data.salesChart.weeks.map((w, i) => (
              <div className="sd-bar-col" key={i}>
                <div className="sd-bar" style={{ height: `${Math.max(4, (w.amount / maxWeekAmount) * 100)}%` }} />
                <span className="sd-bar-label">{w.label}</span>
              </div>
            ))}
            {data.salesChart.neededPerWeek !== null && (
              <div className="sd-bar-col">
                <div className="sd-bar sd-bar-needed" style={{ height: `${Math.max(4, (data.salesChart.neededPerWeek / maxWeekAmount) * 100)}%` }} />
                <span className="sd-bar-label">Needed/wk</span>
              </div>
            )}
          </div>
          <div className="sd-chart-footer">
            <div><strong>{data.salesChart.ordersCount}</strong><span>Orders this month</span></div>
            <div><strong>₹{data.salesChart.avgOrder.toLocaleString()}</strong><span>Average order</span></div>
            <div><strong>{data.salesChart.bestSeller || '—'}</strong><span>Best seller</span></div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Today's visits</h3>
            <button className="sd-link-btn" onClick={() => navigate('/route-tracking')}>
              <MapPin size={14} /> Open map
            </button>
          </div>
          {data.todaysVisits.length > 0 ? (
            <div className="sd-visit-list">
              {data.todaysVisits.map(v => (
                <div className="sd-visit-item" key={v.id}>
                  <span className={`sd-visit-dot ${v.inProgress ? 'active' : 'done'}`} />
                  <div className="sd-visit-info">
                    <span className="sd-visit-name">{v.customerName}</span>
                    <span className="sd-visit-meta">
                      {v.location ? `${v.location} · ` : ''}
                      {format(new Date(v.checkInTime), 'h:mm a')}
                      {v.inProgress
                        ? ' · Checked in'
                        : v.amountCollected
                          ? ` · Collected ₹${v.amountCollected.toLocaleString()}`
                          : v.orderId
                            ? ' · Order placed'
                            : ` · ${v.outcome ? OUTCOME_LABELS[v.outcome] || v.outcome : 'Visited'}`}
                    </span>
                  </div>
                  {v.inProgress && (
                    <button className="btn btn-sm btn-primary" onClick={() => navigate('/my-route')}>Check out</button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state"><p>No visits checked in yet today.</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Recent orders</h3>
            <button className="sd-link-btn" onClick={() => navigate('/my-orders')}>View all</button>
          </div>
          {data.recentOrders.length > 0 ? (
            <div className="table-container">
              <table className="table">
                <thead>
                  <tr><th>Dealer</th><th>Items</th><th>Amount</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {data.recentOrders.map(o => {
                    const s = ORDER_STATUS_LABELS[o.status] || ORDER_STATUS_LABELS.pending;
                    return (
                      <tr key={o.id}>
                        <td>{o.customerName}</td>
                        <td>{o.itemCount}</td>
                        <td>₹{o.amount.toLocaleString()}</td>
                        <td><span className="sd-pill" style={{ background: s.bg, color: s.color }}>{s.label}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state"><p>No orders yet.</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Payments to collect</h3>
          </div>
          {data.paymentsToCollect.length > 0 ? (
            <div className="sales-list">
              {data.paymentsToCollect.map(p => (
                <div className="sale-item" key={p.customerId}>
                  <div className="sale-info">
                    <span className="sale-customer">{p.name}</span>
                    <span className="sale-meta">
                      {p.daysOverdue > 0 ? `${p.daysOverdue} days overdue` : p.daysOverdue === 0 ? 'Due today' : `Due in ${Math.abs(p.daysOverdue)} days`}
                    </span>
                  </div>
                  <span className="sale-amount">₹{p.amount.toLocaleString()}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state"><p>No outstanding payments. 🎉</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>My current stock</h3>
            <button className="sd-link-btn" onClick={() => navigate('/take-product')}>
              Take from branch <ExternalLink size={12} />
            </button>
          </div>
          {data.currentStock.length > 0 ? (
            <div className="table-container">
              <table className="table">
                <thead>
                  <tr><th>Product</th><th>In hand</th><th>Sold (month)</th><th>Level</th></tr>
                </thead>
                <tbody>
                  {data.currentStock.map(s => (
                    <tr key={s.productId}>
                      <td>{s.productName}{s.unit ? ` · ${s.unit}` : ''}</td>
                      <td>{s.inHand}</td>
                      <td>{s.soldThisMonth}</td>
                      <td><span className={`stock-qty ${s.level === 'low' ? 'critical' : ''}`}>{s.level === 'low' ? 'Low' : 'Good'}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state"><p>No products with you. Take products from branch.</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>This month</h3>
          </div>
          <div className="sd-mini-stats">
            <div className="sd-mini-stat">
              <CalendarCheck size={18} />
              <div><strong>{data.monthSummary.attendanceDaysPresent}/{data.monthSummary.attendanceDaysTotal}</strong><span>Days present</span></div>
            </div>
            <div className="sd-mini-stat">
              <Footprints size={18} />
              <div><strong>{data.monthSummary.dealerVisits}</strong><span>Dealer visits · avg {data.monthSummary.avgVisitsPerDay}/day</span></div>
            </div>
            <div className="sd-mini-stat">
              <Receipt size={18} />
              <div><strong>₹{data.monthSummary.expensesTotal.toLocaleString()}</strong><span>{data.monthSummary.expensesPendingAmount > 0 ? `₹${data.monthSummary.expensesPendingAmount.toLocaleString()} awaiting approval` : 'Expenses'}</span></div>
            </div>
            <div className="sd-mini-stat">
              <UserPlus size={18} />
              <div><strong>{data.monthSummary.newDealers}</strong><span>{data.monthSummary.newDealersPending > 0 ? `${data.monthSummary.newDealersPending} application pending` : 'New dealers'}</span></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
