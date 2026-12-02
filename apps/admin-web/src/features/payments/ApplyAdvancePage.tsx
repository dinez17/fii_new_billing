import { useNavigate } from "react-router-dom";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { EntitySelect } from "../../components/EntitySelect";
import { api, errMessage } from "../../lib/api";
import { formatDate } from "../../lib/date";

interface AdvanceOptions {
  advances: { id: string; receiptNumber: string; paymentDate: string; available: string }[];
  invoices: { id: string; invoiceNumber: string; invoiceDate: string; balance: string }[];
}

const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const cents = (value: string) => Math.round(Number(value) * 100);

export function ApplyAdvancePage() {
  const navigate = useNavigate();
  const close = () => navigate("/payments");
  const qc = useQueryClient();
  const [customerId, setCustomerId] = useState("");
  const [paymentId, setPaymentId] = useState("");
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const options = useQuery({
    queryKey: ["advance-options", customerId],
    enabled: !!customerId,
    queryFn: async ({ signal }) => (await api.get<AdvanceOptions>(`/payments/advances/${customerId}`, { signal })).data,
  });
  const receipt = options.data?.advances.find(row => row.id === paymentId);
  const remaining = cents(receipt?.available ?? "0");
  const allocation = (options.data?.invoices ?? []).flatMap(invoice => {
    const amount = amounts[invoice.id];
    return amount && Number(amount) > 0 ? [{ invoiceId: invoice.id, amount }] : [];
  });
  const total = allocation.reduce((sum, row) => sum + cents(row.amount), 0);
  const valid = Object.entries(amounts).every(([id, value]) => !value ||
    (/^\d{1,12}(\.\d{1,2})?$/.test(value) && cents(value) <= cents(options.data?.invoices.find(row => row.id === id)?.balance ?? "0")));
  const apply = useMutation({
    mutationFn: async () => (await api.post<{ receiptNumber: string; applied: string; remaining: string }>(
      `/payments/${paymentId}/apply-advance`, { requestId, allocations: allocation })).data,
    onSuccess: () => { void qc.invalidateQueries(); },
  });
  const reset = () => { setAmounts({}); setRequestId(crypto.randomUUID()); apply.reset(); };

  function autoAllocate() {
    let available = remaining;
    const next: Record<string, string> = {};
    const invoices = [...(options.data?.invoices ?? [])].sort((a, b) =>
      a.invoiceDate.localeCompare(b.invoiceDate) || a.invoiceNumber.localeCompare(b.invoiceNumber, "en", { numeric: true }) || a.id.localeCompare(b.id));
    for (const invoice of invoices.slice(0, 100)) {
      if (available <= 0) break;
      const amount = Math.min(available, cents(invoice.balance));
      if (amount <= 0) continue;
      next[invoice.id] = (amount / 100).toFixed(2);
      available -= amount;
    }
    reset();
    setAmounts(next);
  }

  return <section className="advance-page" aria-labelledby="apply-advance-title">
    <div className="page-heading">
      <h2 className="page-title" id="apply-advance-title">Apply advance</h2>
      <button onClick={close} disabled={apply.isPending}>Back to payments</button>
    </div>
    {apply.data ? <div className="card" role="status">
      <p>Applied {money.format(Number(apply.data.applied))} from receipt {apply.data.receiptNumber}.</p>
      <p>Remaining advance {money.format(Number(apply.data.remaining))}.</p>
      <div className="actions"><button onClick={close}>Done</button></div>
    </div> : <>
      <fieldset className="advance-fields" disabled={apply.isPending}>
        <div className="card advance-selectors"><div>
        <label>Customer</label>
        <EntitySelect kind="customers" value={customerId} onChange={id => { setCustomerId(id); setPaymentId(""); reset(); }}/>
        </div><div>
        {options.isFetching && <p role="status">Loading advances and outstanding invoices…</p>}
        {options.isError && <p className="error">{errMessage(options.error)}</p>}
        {options.data && <>
          {options.data.advances.length ? <label>Advance receipt
            <select value={paymentId} onChange={e => { setPaymentId(e.target.value); reset(); }}>
              <option value="">Select receipt</option>
              {options.data.advances.map(row => <option key={row.id} value={row.id}>
                {row.receiptNumber} · {formatDate(row.paymentDate)} · {money.format(Number(row.available))} available
              </option>)}
            </select>
          </label> : <p>No unapplied advance receipts for this customer.</p>}
        </>}
        </div></div>
          {receipt && (options.data?.invoices.length ? <div className="card advance-invoices">
            <div className="advance-invoice-heading"><h3>Outstanding invoices</h3><button onClick={autoAllocate} disabled={options.isFetching}>Auto-allocate oldest first</button></div>
            <div className="advance-table-scroll">
            <table><thead><tr><th>Invoice</th><th>Outstanding</th><th>Apply ₹</th><th>Balance after</th></tr></thead><tbody>
              {options.data.invoices.map(invoice => <tr key={invoice.id}>
                <td>{invoice.invoiceNumber}<br/><small>{formatDate(invoice.invoiceDate)}</small></td>
                <td>{money.format(Number(invoice.balance))}</td>
                <td><input type="number" min="0" step="0.01" max={invoice.balance}
                  aria-label={`Amount to apply to ${invoice.invoiceNumber}`} value={amounts[invoice.id] ?? ""}
                  onChange={e => { setAmounts({ ...amounts, [invoice.id]: e.target.value }); setRequestId(crypto.randomUUID()); apply.reset(); }}/></td>
                <td>{money.format((cents(invoice.balance) - cents(amounts[invoice.id] || "0")) / 100)}</td>
              </tr>)}
            </tbody></table></div>
            {total > remaining && <p className="error">The total exceeds the available advance.</p>}
          </div> : <p className="card">This customer has no outstanding invoices.</p>)}
      </fieldset>
      {apply.isError && <p className="error">{errMessage(apply.error)}</p>}
      <div className="card advance-footer">
        {receipt && <dl className="advance-summary" aria-live="polite">
          <div><dt>Available advance</dt><dd>{money.format(remaining / 100)}</dd></div>
          <div><dt>Applying</dt><dd>{money.format(total / 100)}</dd></div>
          <div><dt>Advance remaining</dt><dd>{money.format((remaining - total) / 100)}</dd></div>
        </dl>}
        <div className="actions">
        <button onClick={close} disabled={apply.isPending}>Cancel</button>
        <button className="primary" disabled={!receipt || !valid || total <= 0 || total > remaining || allocation.length > 100 || apply.isPending || options.isFetching}
          onClick={() => apply.mutate()}>{apply.isPending ? "Applying…" : "Apply advance"}</button>
        </div>
      </div>
    </>}
  </section>;
}
