import { useEffect, useState } from 'react';
import { salesApi } from '../../services/api';
import './Sales.css';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

type ProductSalesRow = { productId: string; productName: string; unit: string | null; quantity: number; revenue: number };

// Product-wise quantity sold, for a salesman to see their own best/worst
// movers and an admin/manager to see it across everyone — same data,
// scoped server-side by the viewer's Data Scope.
export function ProductSalesReport() {
  const currentYear = new Date().getFullYear();
  const [period, setPeriod] = useState<'month' | 'year'>('month');
  const [month, setMonth] = useState(new Date().getMonth());
  const [year, setYear] = useState(currentYear);
  const [products, setProducts] = useState<ProductSalesRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    salesApi.getProductSales({ year, month: period === 'month' ? month + 1 : undefined })
      .then(res => setProducts(res.products))
      .catch(err => console.error('Failed to load product sales report:', err))
      .finally(() => setLoading(false));
  }, [period, month, year]);

  const years = [currentYear, currentYear - 1, currentYear - 2];
  const totalQty = products.reduce((s, p) => s + p.quantity, 0);
  const totalRevenue = products.reduce((s, p) => s + p.revenue, 0);
  const maxQty = Math.max(1, ...products.map(p => p.quantity));

  return (
    <div>
      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <select className="form-select" value={period} onChange={e => setPeriod(e.target.value as 'month' | 'year')} style={{ minWidth: 110 }}>
            <option value="month">Monthly</option>
            <option value="year">Yearly</option>
          </select>
          {period === 'month' && (
            <select className="form-select" value={month} onChange={e => setMonth(Number(e.target.value))} style={{ minWidth: 150 }}>
              {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
            </select>
          )}
          <select className="form-select" value={year} onChange={e => setYear(Number(e.target.value))} style={{ minWidth: 100 }}>
            {years.map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
      </div>

      {loading ? (
        <div className="empty-state"><p>Loading product sales...</p></div>
      ) : products.length === 0 ? (
        <div className="empty-state"><p>No sales recorded for this period.</p></div>
      ) : (
        <>
          <div className="sales-stats">
            <div className="sales-stat">
              <div className="sales-stat-value">{totalQty.toLocaleString()}</div>
              <div className="sales-stat-label">Units sold</div>
            </div>
            <div className="sales-stat">
              <div className="sales-stat-value">₹{totalRevenue.toLocaleString()}</div>
              <div className="sales-stat-label">Revenue</div>
            </div>
            <div className="sales-stat">
              <div className="sales-stat-value">{products.length}</div>
              <div className="sales-stat-label">Products sold</div>
            </div>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Product</th>
                    <th style={{ textAlign: 'right' }}>Qty sold</th>
                    <th style={{ textAlign: 'right' }}>Revenue</th>
                    <th>Share</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map((p, i) => (
                    <tr key={p.productId}>
                      <td>{i + 1}</td>
                      <td>{p.productName}{p.unit ? ` (${p.unit})` : ''}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600 }}>{p.quantity}</td>
                      <td style={{ textAlign: 'right' }}>₹{p.revenue.toLocaleString()}</td>
                      <td>
                        <div style={{ width: 100, height: 6, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden' }}>
                          <div style={{ width: `${(p.quantity / maxQty) * 100}%`, height: '100%', background: i === 0 ? '#16a34a' : '#93c5fd' }} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
