import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Target, X } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { dashboardApi, targetApi, leavesApi, expendituresApi, ordersApi, type ManagerDashboardSummary } from '../../services/api';
import { format } from 'date-fns';
import './Dashboard.css';

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good Morning';
  if (hour < 17) return 'Good Afternoon';
  return 'Good Evening';
}

const ATTENDANCE_BADGE: Record<string, { label: string; bg: string; color: string }> = {
  present: { label: 'Present', bg: '#e8f5e9', color: '#2e7d32' },
  half_day: { label: 'Half day', bg: '#fff3e0', color: '#e65100' },
  late: { label: 'Present (late)', bg: '#fff3e0', color: '#e65100' },
  on_leave: { label: 'On leave', bg: '#e3f2fd', color: '#1565c0' },
  absent: { label: 'Absent', bg: '#ffebee', color: '#c62828' },
};

const LEAVE_STATUS: Record<string, { label: string; bg: string; color: string }> = {
  pending: { label: 'Pending', bg: '#fff3e0', color: '#e65100' },
  approved: { label: 'Approved', bg: '#e8f5e9', color: '#2e7d32' },
  rejected: { label: 'Rejected', bg: '#ffebee', color: '#c62828' },
};

const WAITING_TYPE_LABEL: Record<string, string> = { leave: 'Leave', expense: 'Expense', order: 'Order' };

export function ManagerDashboard() {
  const { currentUser } = useStore();
  const navigate = useNavigate();
  const [data, setData] = useState<ManagerDashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [showTargetsModal, setShowTargetsModal] = useState(false);
  const [targetDrafts, setTargetDrafts] = useState<Record<string, string>>({});
  const [savingTargets, setSavingTargets] = useState(false);
  const waitingRef = useRef<HTMLDivElement>(null);

  const load = () => {
    dashboardApi.getManagerSummary()
      .then(setData)
      .catch(err => console.error('Failed to load manager dashboard:', err))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const openTargetsModal = () => {
    const drafts: Record<string, string> = {};
    (data?.teamPerformance || []).forEach(p => { drafts[p.id] = p.target ? String(p.target) : ''; });
    setTargetDrafts(drafts);
    setShowTargetsModal(true);
  };

  const saveTargets = async () => {
    setSavingTargets(true);
    try {
      await Promise.all(
        Object.entries(targetDrafts).map(([userId, value]) =>
          targetApi.setTarget(userId, value.trim() === '' ? null : parseFloat(value))
        )
      );
      setShowTargetsModal(false);
      setLoading(true);
      load();
    } catch (err: any) {
      alert(err.message || 'Failed to save targets');
    } finally {
      setSavingTargets(false);
    }
  };

  const actOnItem = async (type: string, id: string, action: 'approve' | 'reject') => {
    try {
      if (type === 'leave') {
        if (action === 'approve') await leavesApi.approve(id);
        else {
          const reason = prompt('Reason for rejecting this leave request:');
          if (reason === null) return;
          await leavesApi.reject(id, reason);
        }
      } else if (type === 'expense') {
        if (action === 'approve') await expendituresApi.approve(id);
        else {
          const reason = prompt('Reason for rejecting this expense:');
          if (reason === null) return;
          await expendituresApi.reject(id, reason);
        }
      } else if (type === 'order') {
        if (action === 'approve') await ordersApi.approveOrder(id);
        else {
          const reason = prompt('Reason for rejecting this order:');
          if (reason === null) return;
          await ordersApi.rejectOrder(id, reason);
        }
      }
      load();
    } catch (err: any) {
      alert(err.message || `Failed to ${action}`);
    }
  };

  if (loading || !data) {
    return (
      <div className="dashboard">
        <div className="page-header"><h1>{getGreeting()}, {currentUser?.name}!</h1></div>
        <div className="empty-state"><p>{loading ? 'Loading dashboard...' : "Couldn't load the dashboard. Try refreshing."}</p></div>
      </div>
    );
  }

  if (data.teamSize === 0) {
    return (
      <div className="dashboard">
        <div className="page-header"><h1>{getGreeting()}, {currentUser?.name}!</h1></div>
        <div className="empty-state"><p>No team members report to you yet. Assign salesmen to your team from Employee management ("Reports To").</p></div>
      </div>
    );
  }

  const subtitleBits = [
    `${data.onField} of ${data.teamSize} on the field`,
    (data.pendingApprovalsCount || 0) > 0 ? `${data.pendingApprovalsCount} approval${data.pendingApprovalsCount === 1 ? '' : 's'} waiting` : null,
    data.team?.pct !== null && data.team?.pct !== undefined ? `team is at ${data.team.pct}% of the ${format(new Date(), 'MMMM')} target with ${data.team.daysLeftInMonth} days left` : null,
  ].filter(Boolean).join(' · ');

  const teamMonthSales = data.teamPerformance?.reduce((s, p) => s + p.monthSales, 0) || 0;
  const teamVisitsToday = data.teamPerformance?.reduce((s, p) => s + p.visitsToday, 0) || 0;
  const teamClientsOwe = data.teamPerformance?.reduce((s, p) => s + p.clientsOwe, 0) || 0;
  const teamPresentCount = data.teamPerformance?.filter(p => ['present', 'half_day', 'late'].includes(p.attendance.status)).length || 0;

  return (
    <div className="dashboard">
      <div className="page-header md-header">
        <div>
          <p className="ad-date">{format(new Date(), 'EEEE, dd MMMM yyyy')}</p>
          <h1>{getGreeting()}, {currentUser?.name}</h1>
          {subtitleBits && <p className="ad-subtitle">{subtitleBits}</p>}
        </div>
        <div className="sd-header-actions">
          <button className="btn btn-secondary" onClick={openTargetsModal}>Set targets</button>
          <button className="btn btn-primary sd-new-order" onClick={() => waitingRef.current?.scrollIntoView({ behavior: 'smooth' })}>
            Review approvals {(data.pendingApprovalsCount || 0) > 0 ? `(${data.pendingApprovalsCount})` : ''}
          </button>
        </div>
      </div>

      <div className="stats-grid">
        {data.team?.target ? (
          <button type="button" className="stat-card sd-target-card stat-card-clickable" onClick={openTargetsModal}>
            <div className="stat-card-icon" style={{ background: 'rgba(37, 99, 235, 0.1)', color: '#2563eb' }}><Target size={24} /></div>
            <div className="stat-card-label">Team target · {format(new Date(), 'MMMM')}</div>
            <div className="stat-card-value sd-target-value">₹{(data.team.achieved || 0).toLocaleString()} <span className="sd-target-of">/ ₹{data.team.target.toLocaleString()}</span></div>
            <div className="sd-progress-track"><div className="sd-progress-fill" style={{ width: `${data.team.pct}%` }} /></div>
            <div className="sd-progress-caption">{data.team.pct}% · needs ₹{(data.team.neededPerDay || 0).toLocaleString()} a day</div>
          </button>
        ) : (
          <button type="button" className="stat-card stat-card-clickable" onClick={openTargetsModal}>
            <div className="stat-card-value">₹{teamMonthSales.toLocaleString()}</div>
            <div className="stat-card-label">Team sales this month</div>
            <div className="sd-stat-caption">No target set — tap to set one</div>
          </button>
        )}

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/all-sales')}>
          <div className="stat-card-value">₹{(data.todaySales?.amount || 0).toLocaleString()}</div>
          <div className="stat-card-label">Team sales today</div>
          <div className="sd-stat-caption">{data.todaySales?.orderCount || 0} orders · {data.todaySales?.visitsDone || 0} visits done</div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/attendance-management')}>
          <div className="stat-card-value">{data.attendanceToday?.present || 0} / {data.attendanceToday?.total || 0}</div>
          <div className="stat-card-label">Attendance today</div>
          <div className="sd-stat-caption">{data.attendanceToday?.onLeave || 0} on leave · {data.attendanceToday?.absent || 0} absent · {data.attendanceToday?.late || 0} late</div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/customer-ledger')}>
          <div className="stat-card-value">₹{(data.clientsOwe?.total || 0).toLocaleString()}</div>
          <div className="stat-card-label">Team's clients owe</div>
          <div className="sd-stat-caption">₹{(data.clientsOwe?.overdue30Plus || 0).toLocaleString()} overdue 30+ days</div>
        </button>

        <button type="button" className="stat-card stat-card-clickable" onClick={() => navigate('/customer-ledger')}>
          <div className="stat-card-value">{data.activeClients?.total || 0}</div>
          <div className="stat-card-label">Active clients</div>
          <div className="sd-stat-caption">+{data.activeClients?.newThisMonth || 0} new this month · {data.activeClients?.inactive || 0} inactive</div>
        </button>
      </div>

      <div className="card">
        <div className="card-header"><h3>Team performance</h3></div>
        <div className="table-container">
          <table className="table">
            <thead>
              <tr><th>Salesman</th><th>Today</th><th>Visits</th><th>Sales ({format(new Date(), 'MMM').toUpperCase()})</th><th>Target achieved</th><th>Clients owe</th></tr>
            </thead>
            <tbody>
              {data.teamPerformance?.map(p => {
                const badge = ATTENDANCE_BADGE[p.attendance.status] || ATTENDANCE_BADGE.absent;
                return (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>
                      <span className="sd-pill" style={{ background: badge.bg, color: badge.color }}>
                        {badge.label}{p.attendance.checkInTime ? ` · ${format(new Date(p.attendance.checkInTime), 'h:mm a')}` : ''}
                      </span>
                    </td>
                    <td>{p.visitsToday}</td>
                    <td>₹{p.monthSales.toLocaleString()}</td>
                    <td>
                      {p.targetPct !== null ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div className="sd-progress-track" style={{ width: 80, margin: 0 }}><div className="sd-progress-fill" style={{ width: `${p.targetPct}%` }} /></div>
                          <span style={{ fontSize: 12 }}>{p.targetPct}%</span>
                        </div>
                      ) : <span style={{ fontSize: 12, color: 'var(--gray-400)' }}>No target</span>}
                    </td>
                    <td>₹{p.clientsOwe.toLocaleString()}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr style={{ fontWeight: 700, background: 'var(--gray-50)' }}>
                <td>Team</td>
                <td>{teamPresentCount} present</td>
                <td>{teamVisitsToday}</td>
                <td>₹{teamMonthSales.toLocaleString()}</td>
                <td>{data.team?.pct !== null && data.team?.pct !== undefined ? `${data.team.pct}%` : '-'}</td>
                <td>₹{teamClientsOwe.toLocaleString()}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <div className="dashboard-grid mt-4">
        <div className="card">
          <div className="card-header"><h3>Attendance this week</h3></div>
          <div className="table-container">
            <table className="table md-week-table">
              <thead>
                <tr><th>Salesman</th>{data.weekDayLabels?.map(d => <th key={d}>{d}</th>)}</tr>
              </thead>
              <tbody>
                {data.attendanceGrid?.map(row => (
                  <tr key={row.id}>
                    <td>{row.name}</td>
                    {row.days.map((status, i) => {
                      const code = status === 'present' ? 'P' : status === 'on_leave' ? 'L' : status === 'absent' ? 'A' : status === 'half_day' ? '½' : status === 'late' ? 'P' : '-';
                      return <td key={i}><span className={`md-att-code md-att-${status || 'none'}`}>{code}</span></td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="ad-footnote">P Present · L Leave · A Absent · ½ Half day / late</p>
        </div>

        <div className="card" ref={waitingRef}>
          <div className="card-header">
            <h3>Waiting for you {(data.pendingApprovalsCount || 0) > 0 && <span className="ad-count-badge">{data.pendingApprovalsCount}</span>}</h3>
          </div>
          {data.waitingForYou && data.waitingForYou.length > 0 ? (
            <div className="md-waiting-list">
              {data.waitingForYou.map(item => (
                <div className="md-waiting-item" key={`${item.type}-${item.id}`}>
                  <span className={`sd-pill md-type-${item.type}`}>{WAITING_TYPE_LABEL[item.type]}</span>
                  <div className="ad-salesman-info">
                    <span className="sd-visit-name">{item.userName} — {item.label}</span>
                    <span className="sd-visit-meta">{item.detail}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-sm" style={{ background: '#ffebee', color: '#c62828', border: '1px solid #ef9a9a' }} onClick={() => actOnItem(item.type, item.id, 'reject')}>Reject</button>
                    <button className="btn btn-sm btn-primary" onClick={() => actOnItem(item.type, item.id, 'approve')}>Approve</button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state"><p>Nothing waiting on you. 🎉</p></div>
          )}
        </div>
      </div>

      <div className="dashboard-grid mt-4">
        <div className="card">
          <div className="card-header">
            <h3>Leaves</h3>
            <button className="sd-link-btn" onClick={() => navigate('/attendance-management')}>Leave calendar</button>
          </div>
          {data.recentLeaves && data.recentLeaves.length > 0 ? (
            <div className="sales-list">
              {data.recentLeaves.map(l => {
                const s = LEAVE_STATUS[l.status] || LEAVE_STATUS.pending;
                return (
                  <div className="sale-item" key={l.id}>
                    <div className="sale-info">
                      <span className="sale-customer">{l.userName}</span>
                      <span className="sale-meta">{l.leaveType} leave · {format(new Date(l.startDate), 'dd MMM')}{l.totalDays > 1 ? ` - ${format(new Date(l.endDate), 'dd MMM')}` : ''}</span>
                    </div>
                    <span className="sd-pill" style={{ background: s.bg, color: s.color }}>{s.label}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="empty-state"><p>No leave requests.</p></div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Clients going quiet</h3>
            <button className="sd-link-btn" onClick={() => navigate('/customer-ledger')}>All clients</button>
          </div>
          {data.clientsGoingQuiet && data.clientsGoingQuiet.length > 0 ? (
            <div className="sales-list">
              {data.clientsGoingQuiet.map(c => (
                <div className="sale-item" key={c.id}>
                  <div className="sale-info">
                    <span className="sale-customer">{c.name}</span>
                    <span className="sale-meta">{c.ownerName} · {c.daysSinceActivity !== null ? `No visit or order in ${c.daysSinceActivity} days` : 'No activity yet'}</span>
                  </div>
                  {c.due > 0 && <span className="sale-amount" style={{ color: '#ef4444' }}>₹{c.due.toLocaleString()} due</span>}
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state"><p>Everyone's been visited recently. 🎉</p></div>
          )}
        </div>
      </div>

      <div className="card mt-4">
        <div className="card-header"><h3>Team this month</h3></div>
        <div className="sd-mini-stats" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
          <div className="sd-mini-stat">
            <div><strong>{data.monthSummary?.attendanceRatePct || 0}%</strong><span>Attendance rate</span></div>
          </div>
          <div className="sd-mini-stat">
            <div><strong>{data.monthSummary?.dealerVisits || 0}</strong><span>Dealer visits · avg {data.monthSummary?.avgVisitsPerPersonPerDay || 0}/person/day</span></div>
          </div>
          <div className="sd-mini-stat">
            <div><strong>₹{(data.monthSummary?.teamExpenses || 0).toLocaleString()}</strong><span>{(data.monthSummary?.teamExpensesPending || 0) > 0 ? `₹${data.monthSummary?.teamExpensesPending.toLocaleString()} pending` : 'Team expenses'}</span></div>
          </div>
          <div className="sd-mini-stat">
            <div><strong>₹{(data.monthSummary?.collectionsThisMonth || 0).toLocaleString()}</strong><span>Collections this month</span></div>
          </div>
        </div>
      </div>

      {showTargetsModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
          <div style={{ background: '#fff', borderRadius: 12, padding: 24, maxWidth: 480, width: '90%', maxHeight: '85vh', overflow: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h3>Set Monthly Targets</h3>
              <button className="btn btn-sm btn-secondary" onClick={() => setShowTargetsModal(false)}><X size={14} /></button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {(data.teamPerformance || []).map(p => (
                <div key={p.id} className="form-group" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 0 }}>
                  <label className="form-label" style={{ flex: 1, marginBottom: 0 }}>{p.name}</label>
                  <input
                    type="number"
                    className="form-input"
                    style={{ width: 160 }}
                    placeholder="e.g. 100000"
                    value={targetDrafts[p.id] ?? ''}
                    onChange={e => setTargetDrafts({ ...targetDrafts, [p.id]: e.target.value })}
                    min="0"
                  />
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
              <button className="btn btn-secondary" onClick={() => setShowTargetsModal(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={saveTargets} disabled={savingTargets}>{savingTargets ? 'Saving...' : 'Save Targets'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
